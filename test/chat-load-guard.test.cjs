'use strict';

// The chat-load guard (spec E16): a failed load of the open chat holds every chat save until a reload,
// shown as `chatNotLoaded` while the page stays holder in the lease file; a save of the open chat asked
// for before that chat is in the page is held and never sent. Invented data only.

const test = require('node:test');
const assert = require('node:assert');
const { isOpenChatLoad, isOpenChatSave, openChatState, isChatLoad, STORAGE_KEYS, ACTION, CHAT_LOAD_WAIT_MS, CHAT_LOAD_SETTLE_MS } = require('../session-lease.js');
const { leaseFile, LEASE } = require('./helpers/fake-server.cjs');
const { createFakeWindow, flush, track } = require('./helpers/fake-window.cjs');
const { EVENT_TYPES, createEventSource } = require('./helpers/fake-st.cjs');

const CHARACTER = Object.freeze({ avatar: 'Example Character.png', chat: 'Example Chat' });
const OTHER = Object.freeze({ avatar: 'Other Character.png', chat: 'Other Chat' });
const GROUP_CHAT = 'Example Group Chat';

/** ST's context with a loaded character chat open (or a group chat with `group`). */
function stContext({ group = false } = {}) {
    const characters = [Object.assign({}, CHARACTER), Object.assign({}, OTHER)];
    return {
        characters,
        characterId: group ? undefined : 0,
        groupId: group ? 'example-group' : null,
        getCurrentChatId: () => (group ? GROUP_CHAT : characters[0].chat),
        chat: [{ is_user: false, mes: 'Hello.' }],
        chatMetadata: { integrity: 'example-integrity' },
    };
}

/** The body of ST's `getChat()` for a character. */
const loadBody = (character = CHARACTER) => JSON.stringify({ ch_name: 'Example', file_name: character.chat, avatar_url: character.avatar });
const groupLoadBody = (id = GROUP_CHAT) => JSON.stringify({ id });
/** A chat save as ST sends it: the header with the chat's integrity, then the greeting. */
const saveBody = () => JSON.stringify({ file_name: CHARACTER.chat, avatar_url: CHARACTER.avatar, chat: [{ chat_metadata: { integrity: 'example-integrity' } }, { mes: 'Hello.' }] });

const post = (body) => ({ method: 'POST', body });

/**
 * A holder page with ST's context, answering chat loads through `answer(url, init)`.
 * @returns {object} The fake window, with `loads` (the chat loads that reached the server).
 */
async function holderPage({ group = false, storage, context = stContext({ group }), holdTimer } = {}) {
    const w = createFakeWindow({ files: { [LEASE]: leaseFile({ holder: 'page-a' }) }, storage, holdTimer });
    w.answer = () => Response.json([{ chat_metadata: {} }]);
    w.server.stResponder = (url, init) => (isChatLoad(url) ? w.answer(url, init) : Response.json({ ok: true }));
    w.logs = [];
    w.win.console.warn = (prefix, message, details) => { w.logs.push({ message, details }); };
    w.install();
    w.win.SillyTavern = { getContext: () => context };
    await flush();
    return w;
}

const sent = (w, path) => w.server.stRequests.filter((r) => r.url === path).length;
const chatNotLoadedReports = (w) => w.events.filter((e) => e.type === 'leaseState' && e.reason === 'chatNotLoaded');

/** A chat load ST makes and reads to the end, as `getChat()` does; resolves to 'ok' or 'failed'. */
async function load(w, path = '/api/chats/get', body = loadBody()) {
    try {
        const response = await w.win.fetch(path, post(body));
        if (!response.ok) return 'failed';
        await response.json();
        return 'ok';
    } catch (error) {
        return 'failed';
    }
}

const FAILURES = {
    network: () => { throw new TypeError('Failed to fetch'); },
    500: () => new Response('error', { status: 500 }),
    502: () => new Response('Bad Gateway', { status: 502 }),
    429: () => new Response('Too Many Requests', { status: 429 }),
    'a body that breaks off': () => new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode('[{"chat_metadata":'));
            controller.error(new TypeError('network error'));
        },
    }), { status: 200 }),
};

test('isOpenChatLoad: the open character chat by file and avatar, the open group chat by id', () => {
    const character = stContext();
    const group = stContext({ group: true });
    assert.strictEqual(isOpenChatLoad('/api/chats/get', loadBody(), character), true);
    assert.strictEqual(isOpenChatLoad('/api/chats/get', loadBody(OTHER), character), false, 'another character’s chat');
    assert.strictEqual(isOpenChatLoad('/api/chats/get', JSON.stringify({ file_name: CHARACTER.chat, avatar_url: OTHER.avatar }), character), false, 'same name, other avatar');
    assert.strictEqual(isOpenChatLoad('/api/chats/group/get', groupLoadBody(), character), false, 'a group chat while a character is open');
    assert.strictEqual(isOpenChatLoad('/api/chats/group/get', groupLoadBody(), group), true);
    assert.strictEqual(isOpenChatLoad('/api/chats/group/get', groupLoadBody('Other Group Chat'), group), false);
    assert.strictEqual(isOpenChatLoad('/api/chats/get', loadBody(), group), false, 'a character chat while a group is open');
    assert.strictEqual(isOpenChatLoad('/api/chats/get', loadBody(), Object.assign(stContext(), { characterId: undefined })), false, 'nothing open');
});

test('isOpenChatLoad: an unreadable body or no context is unknown (null)', () => {
    for (const body of [undefined, null, 'not json', '[1]', new Uint8Array(2)]) {
        assert.strictEqual(isOpenChatLoad('/api/chats/get', body, stContext()), null, String(body));
    }
    assert.strictEqual(isOpenChatLoad('/api/chats/get', loadBody(), null), null);
    assert.strictEqual(isOpenChatLoad('/api/chats/get', loadBody(), {}), null);
    assert.strictEqual(isOpenChatLoad('/api/chats/get', loadBody(), { getCurrentChatId: () => { throw new ReferenceError('x'); } }), null);
    assert.strictEqual(isOpenChatLoad('/api/chats/get', loadBody(), { getCurrentChatId: () => 'x', characterId: 0 }), null, 'no characters list');
});

for (const [name, answer] of Object.entries(FAILURES)) {
    test(`failed load (${name}), then a save: held, never sent, chatNotLoaded once with its actions`, async () => {
        const w = await holderPage();
        w.answer = answer;
        assert.strictEqual(await load(w), 'failed');
        const uploads = w.harness.uploads.length;
        const first = track(w.win.fetch('/api/chats/save', post(saveBody())));
        const second = track(w.win.fetch('/api/chats/save', post(saveBody())));
        await flush();
        assert.strictEqual(first.settled(), false);
        assert.strictEqual(second.settled(), false);
        assert.strictEqual(sent(w, '/api/chats/save'), 0);
        const reports = chatNotLoadedReports(w);
        assert.strictEqual(reports.length, 1);
        assert.deepStrictEqual([reports[0].state, reports[0].actions], ['parked', [ACTION.refresh, ACTION.turnOffProtection]]);
        assert.strictEqual(reports[0].epoch, 4, 'still the epoch it holds');
        assert.strictEqual(w.harness.uploads.length, uploads, 'the lease file isn’t touched');
        assert.strictEqual(w.harness.leaseFile().holder.startsWith('page-a.'), true, 'still holder in the file');
        const logged = w.logs.filter((l) => l.message.startsWith('chat '));
        assert.deepStrictEqual(logged.map((l) => l.message), ['chat load failed', 'chat save held: chat didn\'t load', 'chat save held: chat didn\'t load']);
        assert.deepStrictEqual(Object.keys(logged[0].details).sort(), ['openChat', 'path', 'why']);
        assert.match(logged[0].details.why, name === 'network' || name === 'a body that breaks off' ? /^network$/ : /^status \d{3}$/);
        assert.ok(!JSON.stringify(w.logs).includes('Hello.'), 'no chat content in the logs');
    });
}

test('other requests pass while marked and after a save was held', async () => {
    const w = await holderPage();
    w.answer = FAILURES[500];
    await load(w);
    assert.strictEqual((await w.win.fetch('/api/settings/save', post('{}'))).ok, true, 'before a save is held');
    track(w.win.fetch('/api/chats/save', post(saveBody())));
    await flush();
    assert.strictEqual((await w.win.fetch('/api/settings/save', post('{}'))).ok, true, 'after');
    assert.strictEqual(sent(w, '/api/settings/save'), 2);
});

test('failed load, then a successful load, then a save: sent', async () => {
    const w = await holderPage();
    w.answer = FAILURES.network;
    await load(w);
    w.answer = () => Response.json([{ chat_metadata: {} }, { mes: 'Hello.' }]);
    assert.strictEqual(await load(w), 'ok');
    assert.strictEqual((await w.win.fetch('/api/chats/save', post(saveBody()))).ok, true);
    assert.strictEqual(chatNotLoadedReports(w).length, 0);
});

test('a held save stays held after a later successful load; Refresh aborts it before the reload', async () => {
    const w = await holderPage();
    w.answer = FAILURES[502];
    await load(w);
    const held = track(w.win.fetch('/api/chats/save', post(saveBody())));
    await flush();
    w.answer = () => Response.json([{ chat_metadata: {} }]);
    assert.strictEqual(await load(w), 'ok');
    const later = track(w.win.fetch('/api/chats/save', post(saveBody())));
    await flush();
    assert.strictEqual(later.settled(), false, 'the page stays guarded until a reload');
    assert.strictEqual(sent(w, '/api/chats/save'), 0);
    assert.strictEqual(w.win.__ttLease.refresh(), true);
    await flush();
    assert.strictEqual(w.win.location.reloads, 1);
    assert.strictEqual(held.result().error.name, 'AbortError');
    assert.strictEqual(later.result().error.name, 'AbortError');
    assert.strictEqual(sent(w, '/api/chats/save'), 0);
});

test('a save with the chat’s matching integrity after a failed load is still held', async () => {
    const w = await holderPage();
    w.answer = FAILURES[500];
    await load(w);
    const save = track(w.win.fetch('/api/chats/save', post(saveBody())));
    await flush();
    assert.strictEqual(save.settled(), false);
    assert.strictEqual(sent(w, '/api/chats/save'), 0);
});

test('successful loads mark nothing; saves pass; a new chat (200 with an empty answer) too', async () => {
    const w = await holderPage();
    assert.strictEqual(await load(w), 'ok');
    w.answer = () => Response.json({});
    assert.strictEqual(await load(w), 'ok');
    assert.strictEqual((await w.win.fetch('/api/chats/save', post(saveBody()))).ok, true);
    assert.strictEqual(chatNotLoadedReports(w).length, 0);
    assert.deepStrictEqual(w.events.filter((e) => e.type === 'leaseState').map((e) => e.state), ['holder']);
});

test('off mode: no guard, the save is sent', async () => {
    const w = await holderPage({ storage: { 'tt-lease-tab-id': 'page-a', [STORAGE_KEYS.off]: '1' } });
    w.answer = FAILURES.network;
    assert.strictEqual(await load(w), 'failed');
    assert.strictEqual((await w.win.fetch('/api/chats/save', post(saveBody()))).ok, true);
    assert.strictEqual(chatNotLoadedReports(w).length, 0);
});

test('group chats: a failed group load holds the group save; a successful one clears the mark', async () => {
    const w = await holderPage({ group: true });
    w.answer = FAILURES[500];
    await load(w, '/api/chats/group/get', groupLoadBody());
    const save = track(w.win.fetch('/api/chats/group/save', post('{}')));
    await flush();
    assert.strictEqual(save.settled(), false);
    assert.strictEqual(chatNotLoadedReports(w).length, 1);

    const other = await holderPage({ group: true });
    other.answer = FAILURES[500];
    await load(other, '/api/chats/group/get', groupLoadBody());
    other.answer = () => Response.json([{ chat_metadata: {} }]);
    assert.strictEqual(await load(other, '/api/chats/group/get', groupLoadBody()), 'ok');
    assert.strictEqual((await other.win.fetch('/api/chats/group/save', post('{}'))).ok, true);
});

test('group network error: nothing saved then, the later save is held', async () => {
    const w = await holderPage({ group: true });
    w.answer = FAILURES.network;
    assert.strictEqual(await load(w, '/api/chats/group/get', groupLoadBody()), 'failed');
    assert.strictEqual(chatNotLoadedReports(w).length, 0, 'nothing shown before a save');
    assert.strictEqual((await w.win.fetch('/api/settings/save', post('{}'))).ok, true);
    const save = track(w.win.fetch('/api/chats/group/save', post('{}')));
    await flush();
    assert.strictEqual(save.settled(), false);
    assert.strictEqual(sent(w, '/api/chats/group/save'), 0);
    assert.strictEqual(chatNotLoadedReports(w).length, 1);
});

test('another chat’s failed load doesn’t mark (renamePastChats, Memory Books)', async () => {
    const w = await holderPage();
    w.answer = FAILURES[500];
    await load(w, '/api/chats/get', loadBody(OTHER));
    await load(w, '/api/chats/group/get', groupLoadBody());
    assert.strictEqual((await w.win.fetch('/api/chats/save', post(saveBody()))).ok, true);
});

test('another chat’s successful load doesn’t clear the mark', async () => {
    const w = await holderPage({ group: true });
    w.answer = FAILURES.network;
    await load(w, '/api/chats/group/get', groupLoadBody());
    w.answer = () => Response.json([{ chat_metadata: {} }]);
    assert.strictEqual(await load(w, '/api/chats/group/get', groupLoadBody('Other Group Chat')), 'ok');
    assert.strictEqual(await load(w, '/api/chats/get', loadBody(OTHER)), 'ok');
    const save = track(w.win.fetch('/api/chats/group/save', post('{}')));
    await flush();
    assert.strictEqual(save.settled(), false);
});

test('an unreadable body or no context: its failure marks, its success doesn’t clear', async () => {
    const w = await holderPage();
    w.answer = FAILURES[500];
    await load(w, '/api/chats/get', 'not json');
    let save = track(w.win.fetch('/api/chats/save', post(saveBody())));
    await flush();
    assert.strictEqual(save.settled(), false, 'an unreadable body’s failure marks');

    const noContext = await holderPage({ context: null });
    noContext.answer = FAILURES.network;
    await load(noContext);
    save = track(noContext.win.fetch('/api/chats/save', post(saveBody())));
    await flush();
    assert.strictEqual(save.settled(), false, 'a load without a context marks when it fails');

    const cleared = await holderPage();
    cleared.answer = FAILURES.network;
    await load(cleared);
    cleared.answer = () => Response.json([{ chat_metadata: {} }]);
    assert.strictEqual(await load(cleared, '/api/chats/get', 'not json'), 'ok');
    await (await cleared.win.fetch('/api/chats/get', { method: 'POST' })).json();
    save = track(cleared.win.fetch('/api/chats/save', post(saveBody())));
    await flush();
    assert.strictEqual(save.settled(), false, 'neither success clears it');
});

test('an aborted load, or one failing while the page unloads, doesn’t mark', async () => {
    const w = await holderPage();
    w.answer = () => { throw new DOMException('aborted', 'AbortError'); };
    assert.strictEqual(await load(w), 'failed');
    let fail;
    w.answer = () => new Promise((resolve, reject) => { fail = reject; });
    const pending = load(w);
    await flush();
    w.fire('pagehide');
    fail(new TypeError('Failed to fetch'));
    assert.strictEqual(await pending, 'failed');
    w.fire('pageshow');
    assert.strictEqual((await w.win.fetch('/api/chats/save', post(saveBody()))).ok, true);
});

test('a synchronous XHR chat save and a chat-save beacon are held / refused while marked', async () => {
    const w = await holderPage();
    w.answer = FAILURES[500];
    await load(w);
    const xhr = w.newXhr();
    xhr.open('POST', '/api/chats/save', false);
    xhr.send(saveBody());
    assert.strictEqual(xhr.sent, undefined);
    assert.strictEqual(w.win.navigator.sendBeacon('/api/chats/save', saveBody()), false);
    assert.strictEqual(w.win.navigator.sendBeacon('/api/settings/save', '{}'), true);
    assert.strictEqual(chatNotLoadedReports(w).length, 1);
});

test('chatNotLoaded offers Turn off protection (reloads) but not Use here or Take over anyway', async () => {
    const w = await holderPage();
    w.answer = FAILURES[500];
    await load(w);
    track(w.win.fetch('/api/chats/save', post(saveBody())));
    await flush();
    assert.deepStrictEqual(await w.win.__ttLease.useHere(), undefined);
    assert.deepStrictEqual(await w.win.__ttLease.takeOverAnyway(), undefined);
    assert.strictEqual(w.win.location.reloads, 0);
    assert.strictEqual(w.win.__ttLease.turnOffProtection(), true);
    await flush();
    assert.strictEqual(w.win.location.reloads, 1);
    assert.strictEqual(w.win.sessionStorage.map.get(STORAGE_KEYS.off), '1');
});

// ---- A save while the open chat isn't in the page yet ------------------------------------------

const PATHS = {
    character: { load: '/api/chats/get', save: '/api/chats/save', loadBody: loadBody(), saveBody: saveBody() },
    group: { load: '/api/chats/group/get', save: '/api/chats/group/save', loadBody: groupLoadBody(), saveBody: JSON.stringify({ id: GROUP_CHAT, chat: [{ chat_metadata: {} }] }) },
};
const CHAT_FILE = [{ chat_metadata: { integrity: 'example-integrity' } }, { is_user: false, mes: 'Hello.' }, { is_user: true, mes: 'Hi.' }];

/**
 * A holder page opening a chat as ST does: its chat emptied, its metadata too (`reread`: kept, as
 * `reloadCurrentChat()` does), every request answered when the test says so. The ways-out timer runs
 * only through `fireHeldTimers` (or, with `holdTimer`, the settle timers instead).
 */
async function openingPage({ group = false, reread = false, holdTimer = CHAT_LOAD_WAIT_MS } = {}) {
    const context = stContext({ group });
    context.chat = [];
    if (!reread) context.chatMetadata = {};
    context.eventSource = createEventSource();
    context.eventTypes = EVENT_TYPES;
    const w = await holderPage({ group, context, holdTimer });
    w.fire('load');
    w.context = context;
    w.paths = PATHS[group ? 'group' : 'character'];
    const waiting = [];
    w.server.stResponder = (url) => (/\/(get|edit)$/.test(url)
        ? new Promise((resolve, reject) => { waiting.push({ url, resolve, reject }); })
        : Response.json({ ok: true }));
    /** Answers the oldest waiting request. */
    w.answerNext = async (response) => {
        waiting.shift().resolve(response);
        await flush();
    };
    w.failNext = async (error) => {
        waiting.shift().reject(error);
        await flush();
    };
    /** ST's load, to the end of its body; the page's chat is filled only by `fill`. */
    w.startLoad = async () => {
        const loading = track(load(w, w.paths.load, w.paths.loadBody));
        await flush();
        return loading;
    };
    w.save = (body = w.paths.saveBody) => track(w.win.fetch(w.paths.save, post(body)));
    /** ST puts the chat into the page; `CHAT_CHANGED` follows. */
    w.fill = (messages = CHAT_FILE.slice(1)) => {
        context.chat = messages;
        context.chatMetadata = { integrity: 'example-integrity' };
    };
    w.chatChanged = async () => {
        context.eventSource.emit(EVENT_TYPES.CHAT_CHANGED);
        await flush();
    };
    w.saves = () => sent(w, w.paths.save);
    return w;
}

const lastState = (w) => w.events.filter((e) => e.type === 'leaseState').at(-1);
const aborted = (save) => save.settled() && save.result().error && save.result().error.name === 'AbortError';

test('openChatState: empty, only typed messages, integrity; no chat open; no context', () => {
    const state = openChatState(stContext());
    assert.deepStrictEqual([state.group, state.empty, state.bare, state.hasIntegrity], [false, false, false, true]);
    assert.notStrictEqual(state.key, openChatState(stContext({ group: true })).key);
    assert.strictEqual(openChatState(Object.assign(stContext(), { chat: [], chatMetadata: {} })).hasIntegrity, false);
    const typed = openChatState(Object.assign(stContext(), { chat: [{ is_user: true }] }));
    assert.deepStrictEqual([typed.empty, typed.bare], [false, true]);
    assert.strictEqual(openChatState(Object.assign(stContext(), { characterId: undefined })).key, null);
    const unknown = openChatState(Object.assign(stContext(), { chat: undefined, chatMetadata: undefined }));
    assert.deepStrictEqual([unknown.empty, unknown.hasIntegrity], [true, true], 'no metadata field: not judged by it');
    assert.strictEqual(openChatState(null), null);
    assert.strictEqual(openChatState({ getCurrentChatId: () => { throw new ReferenceError('x'); } }), null);
});

test('isOpenChatSave: the open chat’s file; another chat’s; a compressed body is unknown', () => {
    assert.strictEqual(isOpenChatSave('/api/chats/save', saveBody(), stContext()), true);
    assert.strictEqual(isOpenChatSave('/api/chats/save', loadBody(OTHER), stContext()), false);
    assert.strictEqual(isOpenChatSave('/api/chats/group/save', groupLoadBody(), stContext({ group: true })), true);
    assert.strictEqual(isOpenChatSave('/api/chats/group/save', groupLoadBody('Other Group Chat'), stContext({ group: true })), false);
    assert.strictEqual(isOpenChatSave('/api/chats/save', new Uint8Array(2), stContext()), null);
});

for (const kind of ['character', 'group']) {
    for (const reread of [false, true]) {
        test(`${kind} chat, ${reread ? 're-read' : 'opened'}: a save during its load is never sent and ends with it; the next one is sent`, async () => {
            const w = await openingPage({ group: kind === 'group', reread });
            const loading = await w.startLoad();
            const save = w.save();
            await flush();
            assert.strictEqual(save.settled(), false);
            await w.answerNext(Response.json(CHAT_FILE));
            assert.strictEqual(loading.result().value, 'ok');
            w.fill();
            await w.chatChanged();
            assert.ok(aborted(save));
            assert.strictEqual(w.saves(), 0);
            const later = w.save();
            await flush();
            assert.strictEqual(later.result().value.ok, true);
            assert.strictEqual(w.saves(), 1);
            assert.strictEqual(w.heldTimers(), 1);
            w.fireHeldTimers();
            assert.strictEqual(chatNotLoadedReports(w).length, 0, 'the timer was cleared or does nothing');
        });
    }
}

test('a save asked for during the load stays unsent when the load ends while its lease check would run', async () => {
    const w = await openingPage({ reread: true });
    await w.startLoad();
    w.harness.advance(5000);
    const save = w.save();
    await w.answerNext(Response.json(CHAT_FILE));
    w.fill();
    await flush();
    assert.ok(aborted(save));
    assert.strictEqual(w.saves(), 0);
});

test('a save asked for just before the load is sent', async () => {
    const w = await openingPage();
    w.fill();
    w.harness.advance(5000);
    const save = w.save();
    w.context.chat = [];
    w.context.chatMetadata = {};
    await w.startLoad();
    assert.strictEqual(save.result().value.ok, true);
    assert.strictEqual(w.saves(), 1);
});

test('the load fails: the held save stays held, chatNotLoaded once, guarded until a reload', async () => {
    for (const fail of [(w) => w.answerNext(new Response('error', { status: 502 })), (w) => w.failNext(new TypeError('Failed to fetch'))]) {
        const w = await openingPage({ reread: true });
        await w.startLoad();
        const save = w.save();
        await flush();
        assert.strictEqual(chatNotLoadedReports(w).length, 0);
        await fail(w);
        assert.strictEqual(chatNotLoadedReports(w).length, 1);
        // ST goes on with an empty chat, then a load works: still guarded.
        await w.chatChanged();
        await w.startLoad();
        await w.answerNext(Response.json(CHAT_FILE));
        w.fill();
        await w.chatChanged();
        const later = w.save();
        await flush();
        assert.deepStrictEqual([save.settled(), later.settled(), w.saves()], [false, false, 0]);
        w.fireHeldTimers();
        assert.strictEqual(chatNotLoadedReports(w).length, 1);
        assert.strictEqual(w.win.__ttLease.refresh(), true);
        await flush();
        assert.ok(aborted(save) && aborted(later));
    }
});

test('opening a chat fails, then ST saves the greeting without integrity: chatNotLoaded at once', async () => {
    for (const group of [false, true]) {
        const w = await openingPage({ group });
        await w.startLoad();
        await w.answerNext(new Response('error', { status: 500 }));
        w.context.chat = [{ is_user: false, mes: 'Hello.' }];
        const greeting = w.save();
        await flush();
        assert.strictEqual(greeting.settled(), false);
        assert.strictEqual(chatNotLoadedReports(w).length, 1);
        assert.strictEqual(w.heldTimers(), 0);
        await w.chatChanged();
        assert.deepStrictEqual([greeting.settled(), w.saves(), lastState(w).reason], [false, 0, 'chatNotLoaded']);
    }
});

test('the load never ends: the ways out after 30 s, gone when the load ends after all', async () => {
    const w = await openingPage();
    await w.startLoad();
    assert.strictEqual(w.heldTimers(), 0, 'nothing held, no timer');
    const save = w.save();
    w.save();
    await flush();
    assert.strictEqual(w.heldTimers(), 1, 'one timer, from the first held save');
    assert.strictEqual(chatNotLoadedReports(w).length, 0);
    w.fireHeldTimers();
    assert.deepStrictEqual([lastState(w).state, lastState(w).reason, lastState(w).actions], ['parked', 'chatNotLoaded', [ACTION.refresh, ACTION.turnOffProtection]]);
    await w.answerNext(Response.json(CHAT_FILE));
    w.fill();
    await w.chatChanged();
    assert.strictEqual(lastState(w).state, 'holder', 'not guarded until a reload');
    assert.ok(aborted(save));
    const later = w.save();
    await flush();
    assert.strictEqual(later.result().value.ok, true);
    assert.strictEqual(chatNotLoadedReports(w).length, 1);
});

test('the load never ends: Refresh ends the held save and reloads', async () => {
    const w = await openingPage();
    await w.startLoad();
    const save = w.save();
    w.fireHeldTimers();
    assert.strictEqual(w.win.__ttLease.refresh(), true);
    await flush();
    assert.ok(aborted(save));
    assert.strictEqual(w.win.location.reloads, 1);
    assert.strictEqual(w.saves(), 0);
});

test('the load fails after the ways out came: still shown, now until a reload', async () => {
    const w = await openingPage();
    await w.startLoad();
    w.save();
    w.fireHeldTimers();
    await w.answerNext(new Response('error', { status: 500 }));
    await w.chatChanged();
    assert.strictEqual(chatNotLoadedReports(w).length, 1);
    assert.strictEqual(lastState(w).reason, 'chatNotLoaded');
});

test('after the ways out go away, what applies underneath shows: fileNotLoaded, or the lease’s reason', async () => {
    const files = await openingPage();
    files.server.readStatus.set('stmb-example.json', 500);
    await files.win.fetch('/user/files/stmb-example.json');
    await files.startLoad();
    files.save();
    track(files.win.fetch('/api/files/upload', post(JSON.stringify({ name: 'stmb-example.json', data: '' }))));
    await flush();
    files.fireHeldTimers();
    assert.strictEqual(lastState(files).reason, 'chatNotLoaded');
    await files.answerNext(Response.json(CHAT_FILE));
    files.fill();
    await files.chatChanged();
    assert.strictEqual(lastState(files).reason, 'fileNotLoaded');

    const lost = await openingPage();
    await lost.startLoad();
    const save = lost.save();
    lost.fireHeldTimers();
    lost.harness.setFile(LEASE, leaseFile({ holder: 'page-b.load', epoch: 9 }));
    track(lost.win.fetch('/api/settings/save', post('{}')));
    await flush();
    assert.strictEqual(lastState(lost).reason, 'lost');
    await lost.answerNext(Response.json(CHAT_FILE));
    lost.fill();
    await lost.chatChanged();
    assert.deepStrictEqual([lastState(lost).state, lastState(lost).reason, save.settled(), lost.saves()], ['parked', 'lost', false, 0]);
});

test('another reader’s load of the open chat with its messages in the page: a save passes', async () => {
    for (const group of [false, true]) {
        const w = await openingPage({ group });
        w.fill();
        await w.startLoad();
        const save = w.save();
        await flush();
        assert.strictEqual(save.result().value.ok, true);
        await w.answerNext(Response.json(CHAT_FILE));
        assert.strictEqual((await w.win.fetch(w.paths.save, post(w.paths.saveBody))).ok, true);
    }
});

test('another reader’s answer while ST’s own load still runs doesn’t end the hold', async () => {
    const w = await openingPage({ reread: true });
    await w.startLoad();
    const other = await w.startLoad();
    const save = w.save();
    await w.answerNext(Response.json(CHAT_FILE));
    assert.strictEqual(other.settled(), false);
    assert.strictEqual(save.settled(), false, 'one of the two still runs');
    assert.strictEqual(w.saves(), 0);
});

test('a save of another chat passes during the load; an unreadable body is held', async () => {
    const w = await openingPage();
    await w.startLoad();
    const other = w.save(loadBody(OTHER));
    const unreadable = w.save(new Uint8Array(2));
    await flush();
    assert.strictEqual(other.result().value.ok, true);
    assert.strictEqual(unreadable.settled(), false);
    assert.strictEqual(w.saves(), 1);
    await w.answerNext(Response.json(CHAT_FILE));
    w.fill();
    await w.chatChanged();
    assert.ok(aborted(unreadable));
});

test('another chat is opened: the held save of the first one ends, though its load still runs', async () => {
    const w = await openingPage();
    await w.startLoad();
    const save = w.save();
    w.context.characterId = 1;
    w.context.getCurrentChatId = () => OTHER.chat;
    w.fill();
    await w.chatChanged();
    assert.ok(aborted(save));
    assert.strictEqual((await w.win.fetch('/api/chats/save', post(loadBody(OTHER)))).ok, true);
    w.fireHeldTimers();
    assert.strictEqual(chatNotLoadedReports(w).length, 0);
});

test('another chat starts to load: the held save of the first one ends, one of the new chat is held', async () => {
    const w = await openingPage();
    await w.startLoad();
    const first = w.save();
    w.context.characterId = 1;
    w.context.getCurrentChatId = () => OTHER.chat;
    track(load(w, '/api/chats/get', loadBody(OTHER)));
    await flush();
    assert.ok(aborted(first), 'ST waits for it before it saves again');
    const second = w.save(loadBody(OTHER));
    await flush();
    assert.strictEqual(second.settled(), false);
    assert.strictEqual(w.saves(), 0);
});

test('a held save ends shortly after the load, before CHAT_CHANGED: handlers of it can save', async () => {
    const w = await openingPage();
    track(load(w).then(() => w.fill()));
    await flush();
    const save = w.save();
    await w.answerNext(Response.json(CHAT_FILE));
    assert.ok(aborted(save));
});

test('a new character chat (no file): a held save ends at the load’s end, ST’s own save passes before CHAT_CHANGED', async () => {
    for (const answer of ['{}', '[]']) {
        const w = await openingPage();
        await w.startLoad();
        const held = w.save();
        await flush();
        await w.answerNext(new Response(answer));
        assert.ok(aborted(held), 'ST waits for it before it saves the greeting');
        w.context.chatMetadata = { integrity: 'new-integrity' };
        const own = w.save();
        await flush();
        assert.strictEqual(own.result().value.ok, true, 'also without a greeting (an empty chat)');
        await w.chatChanged();
        assert.strictEqual(w.saves(), 1);
        assert.strictEqual(chatNotLoadedReports(w).length, 0);
    }
});

test('a new group chat: its greetings are saved without integrity right after the empty load, only then', async () => {
    const w = await openingPage({ group: true });
    const early = w.save();
    await flush();
    assert.strictEqual(early.settled(), false, 'no integrity before the load');
    await w.startLoad();
    await w.answerNext(Response.json([]));
    assert.ok(aborted(early));
    w.context.chat = [{ is_user: false, mes: 'Hello.' }];
    const greetings = w.save();
    await flush();
    assert.strictEqual(greetings.result().value.ok, true);
    await w.chatChanged();
    const after = w.save();
    await flush();
    assert.strictEqual(after.settled(), false, 'the exception ends with CHAT_CHANGED');
});

test('a character re-read: held after the answer until ST replaced the chat, at most for the settle time', async () => {
    const w = await openingPage({ reread: true, holdTimer: CHAT_LOAD_SETTLE_MS });
    await w.startLoad();
    await w.answerNext(Response.json(CHAT_FILE));
    const save = w.save();
    await flush();
    assert.strictEqual(save.settled(), false);
    // A file without messages: ST puts it in the page and saves it before CHAT_CHANGED.
    w.fill([]);
    const own = w.save();
    await flush();
    assert.strictEqual(own.result().value.ok, true);
    assert.strictEqual(w.heldTimers(), 1);
    w.fireHeldTimers();
    await flush();
    assert.ok(aborted(save), 'ST waits for it before it saves');

    // Another reader's load of an empty chat: ST puts nothing in the page.
    const reader = await openingPage({ holdTimer: CHAT_LOAD_SETTLE_MS });
    reader.fill([]);
    await reader.startLoad();
    await reader.answerNext(Response.json(CHAT_FILE.slice(0, 1)));
    reader.fireHeldTimers();
    assert.strictEqual((await reader.win.fetch(reader.paths.save, post(reader.paths.saveBody))).ok, true);
});

test('between a member read and the load ST asks for next: still held; the load ends that wait', async () => {
    const w = await openingPage({ reread: true, holdTimer: CHAT_LOAD_SETTLE_MS });
    track(w.win.fetch('/api/characters/get', post('{}')).then((r) => r.text()));
    await flush();
    await w.answerNext(Response.json({}));
    const save = w.save();
    await flush();
    assert.strictEqual(save.settled(), false);
    // The chat has no file: ST's own save right after the load isn't held by the step before it.
    await w.startLoad();
    await w.answerNext(Response.json([]));
    assert.ok(aborted(save));
    assert.strictEqual((await w.win.fetch(w.paths.save, post(w.paths.saveBody))).ok, true);
});

test('a group re-read: held after the answer until the messages are in the page, typed ones don’t count', async () => {
    const w = await openingPage({ group: true, reread: true });
    await w.startLoad();
    await w.answerNext(Response.json(CHAT_FILE));
    const save = w.save();
    w.context.chat = [{ is_user: true, mes: 'Typed meanwhile.' }];
    const typed = w.save();
    await flush();
    assert.deepStrictEqual([save.settled(), typed.settled(), w.saves()], [false, false, 0]);
    w.fill();
    const full = w.save();
    await flush();
    assert.strictEqual(full.result().value.ok, true, 'the messages are there, before CHAT_CHANGED');
    await w.chatChanged();
    assert.ok(aborted(save) && aborted(typed));
});

test('a group chat whose file has no messages: CHAT_CHANGED ends the hold', async () => {
    const w = await openingPage({ group: true, reread: true });
    await w.startLoad();
    await w.answerNext(Response.json(CHAT_FILE.slice(0, 1)));
    const save = w.save();
    await flush();
    assert.strictEqual(save.settled(), false);
    await w.chatChanged();
    assert.ok(aborted(save));
    assert.strictEqual((await w.win.fetch(w.paths.save, post(w.paths.saveBody))).ok, true);
});

for (const [step, group] of [['/api/characters/get', false], ['/api/characters/get', true], ['/api/groups/edit', true]]) {
    test(`${group ? 'group' : 'character'} re-read: a save while ${step} runs before the load is held, a typed message too`, async () => {
        const w = await openingPage({ group, reread: true });
        const read = track(w.win.fetch(step, post('{}')).then((r) => r.text()));
        await flush();
        const save = w.save();
        w.context.chat = [{ is_user: true, mes: 'Typed meanwhile.' }];
        const typed = w.save();
        await flush();
        assert.deepStrictEqual([save.settled(), typed.settled(), w.saves()], [false, false, 0]);
        await w.answerNext(Response.json({}));
        assert.strictEqual(read.settled(), true);
        assert.ok(aborted(save), 'no load followed');
        assert.strictEqual(w.saves(), 0);
    });
}

test('the load asked for right after such a request, with a message typed meanwhile: the hold goes on', async () => {
    const w = await openingPage({ reread: true });
    const steps = track((async () => {
        await (await w.win.fetch('/api/characters/get', post('{}'))).json();
        await load(w);
    })());
    await flush();
    w.context.chat = [{ is_user: true, mes: 'Typed meanwhile.' }];
    const save = w.save();
    await w.answerNext(Response.json({}));
    assert.strictEqual(save.settled(), false);
    const second = w.save();
    await flush();
    assert.strictEqual(second.settled(), false);
    await w.answerNext(Response.json(CHAT_FILE));
    assert.strictEqual(steps.settled(), true);
    w.fill();
    await w.chatChanged();
    assert.ok(aborted(save) && aborted(second));
    assert.strictEqual(w.saves(), 0);
});

test('a character read or a group save while the open chat has messages holds nothing; a group save never holds a character chat', async () => {
    for (const [group, step, chat] of [[false, '/api/characters/get', CHAT_FILE.slice(1)], [true, '/api/groups/edit', CHAT_FILE.slice(1)], [false, '/api/groups/edit', []]]) {
        const w = await openingPage({ group });
        w.fill(chat);
        track(w.win.fetch(step, post('{}')));
        await flush();
        const save = w.save();
        await flush();
        assert.strictEqual(save.result().value.ok, true, step);
    }
});

test('a chat emptied on purpose (delete the current chat, start a new one) is saved', async () => {
    const w = await openingPage();
    w.fill([]);
    assert.strictEqual((await w.win.fetch(w.paths.save, post(w.paths.saveBody))).ok, true);
});

test('no chat open, or no context: nothing is held; with a load running and no context it is', async () => {
    const none = await openingPage();
    none.context.characterId = undefined;
    assert.strictEqual((await none.win.fetch('/api/chats/save', post(saveBody()))).ok, true);
    none.win.SillyTavern = undefined;
    assert.strictEqual((await none.win.fetch('/api/chats/save', post(saveBody()))).ok, true);
    await none.startLoad();
    const save = none.save();
    await flush();
    assert.strictEqual(save.settled(), false);
});

test('another reader aborts its load of an empty chat, or cancels its body: saves pass', async () => {
    const w = await openingPage();
    w.fill([]);
    await w.startLoad();
    await w.failNext(new DOMException('aborted', 'AbortError'));
    assert.strictEqual((await w.win.fetch(w.paths.save, post(w.paths.saveBody))).ok, true);
    const reading = w.win.fetch(w.paths.load, post(w.paths.loadBody));
    await flush();
    await w.answerNext(Response.json(CHAT_FILE));
    await (await reading).body.cancel();
    assert.strictEqual((await w.win.fetch(w.paths.save, post(w.paths.saveBody))).ok, true);
});

test('a request before the load gets no answer: ST gives up the load, a held save stays held, chatNotLoaded at once', async () => {
    for (const [step, group] of [['/api/characters/get', false], ['/api/characters/get', true], ['/api/groups/edit', true]]) {
        const w = await openingPage({ group, reread: true });
        track(w.win.fetch(step, post('{}')));
        await flush();
        const save = w.save();
        await w.failNext(new TypeError('Failed to fetch'));
        assert.strictEqual(chatNotLoadedReports(w).length, 1, step);
        await flush();
        w.context.chat = [{ is_user: true, mes: 'Typed later.' }];
        const later = w.save();
        await flush();
        assert.deepStrictEqual([save.settled(), later.settled(), w.saves()], [false, false, 0]);

        // Nothing held then: the next save is.
        const quiet = await openingPage({ group, reread: true });
        track(quiet.win.fetch(step, post('{}')));
        await flush();
        await quiet.failNext(new TypeError('Failed to fetch'));
        await flush();
        quiet.context.chat = [{ is_user: true, mes: 'Typed later.' }];
        const typed = quiet.save();
        await flush();
        assert.deepStrictEqual([typed.settled(), quiet.saves(), chatNotLoadedReports(quiet).length], [false, 0, 1]);
    }
});

test('such a request fails while the chat is there, or is aborted: nothing marked', async () => {
    const w = await openingPage();
    w.fill();
    track(w.win.fetch('/api/characters/get', post('{}')));
    await flush();
    await w.failNext(new TypeError('Failed to fetch'));
    assert.strictEqual((await w.win.fetch(w.paths.save, post(w.paths.saveBody))).ok, true);
    w.fill([]);
    track(w.win.fetch('/api/characters/get', post('{}')));
    await flush();
    await w.failNext(new DOMException('aborted', 'AbortError'));
    await flush();
    assert.strictEqual((await w.win.fetch(w.paths.save, post(w.paths.saveBody))).ok, true);
});

test('a failed load, then a new one: a save asked for during it is never sent and not guarded for good', async () => {
    const w = await openingPage({ group: true, reread: true });
    await w.startLoad();
    await w.failNext(new TypeError('Failed to fetch'));
    await w.startLoad();
    w.harness.advance(5000);
    const save = w.save();
    await w.answerNext(Response.json(CHAT_FILE));
    w.fill();
    await w.chatChanged();
    assert.ok(aborted(save));
    assert.strictEqual(w.saves(), 0);
    assert.strictEqual((await w.win.fetch(w.paths.save, post(w.paths.saveBody))).ok, true);
    assert.strictEqual(chatNotLoadedReports(w).length, 0);
});

test('a save asked for after a failed load stays held when a load works before it would be sent', async () => {
    const w = await openingPage({ reread: true });
    await w.startLoad();
    await w.failNext(new TypeError('Failed to fetch'));
    w.harness.advance(5000);
    const save = w.save();
    track(load(w));
    await flush();
    await w.answerNext(Response.json(CHAT_FILE));
    w.fill();
    await w.chatChanged();
    assert.deepStrictEqual([save.settled(), w.saves(), lastState(w).reason], [false, 0, 'chatNotLoaded']);
});

test('a freeze and resume during the load: a save asked for before or meanwhile is never sent and ends once holder again', async () => {
    const context = Object.assign(stContext(), { chat: [], eventSource: createEventSource(), eventTypes: EVENT_TYPES });
    const w = createFakeWindow({ files: { [LEASE]: leaseFile({ holder: 'page-a' }) }, source: 'extension', holdTimer: CHAT_LOAD_WAIT_MS });
    w.win.SillyTavern = { getContext: () => context };
    let answer;
    w.server.stResponder = (url) => (isChatLoad(url) ? new Promise((resolve) => { answer = resolve; }) : Response.json({ ok: true }));
    w.install();
    await flush();
    const loading = track(load(w));
    await flush();
    const before = track(w.win.fetch('/api/chats/save', post(saveBody())));
    w.fireDocument('freeze');
    w.fireDocument('resume');
    const meanwhile = track(w.win.fetch('/api/chats/save', post(saveBody())));
    answer(Response.json(CHAT_FILE));
    // The load ends while the resume's check runs.
    while (!loading.settled()) await new Promise((resolve) => { setImmediate(resolve); });
    context.chat = CHAT_FILE.slice(1);
    context.eventSource.emit(EVENT_TYPES.CHAT_CHANGED);
    await flush(60);
    assert.strictEqual(lastState(w).state, 'holder');
    assert.ok(aborted(before), 'ST waits for it');
    assert.ok(aborted(meanwhile));
    assert.strictEqual(sent(w, '/api/chats/save'), 0);
    assert.strictEqual((await w.win.fetch('/api/chats/save', post(saveBody()))).ok, true);
});

test('CHAT_CHANGED is seen before a listener that was there first and awaits its own save', async () => {
    const w = await openingPage({ group: true, reread: true });
    const source = createEventSource();
    let saved = null;
    source.on(EVENT_TYPES.CHAT_CHANGED, async () => { saved = await w.win.fetch(w.paths.save, post(w.paths.saveBody)); });
    const context = Object.assign(stContext({ group: true }), { chat: [], eventSource: source, eventTypes: EVENT_TYPES });
    const page = await holderPage({ group: true, context, holdTimer: CHAT_LOAD_WAIT_MS });
    w.win = page.win;
    page.fire('load');
    page.answer = () => Response.json(CHAT_FILE.slice(0, 1));
    await load(page, w.paths.load, w.paths.loadBody);
    await source.emit(EVENT_TYPES.CHAT_CHANGED);
    assert.strictEqual(saved && saved.ok, true, 'a file without messages: not held until the ways out');
});

test('CHAT_CHANGED while a new load runs and only a typed message is in the page: the hold goes on', async () => {
    const w = await openingPage({ reread: true });
    await w.startLoad();
    w.context.chat = [{ is_user: true, mes: 'Typed meanwhile.' }];
    await w.chatChanged();
    const save = w.save();
    await flush();
    assert.deepStrictEqual([save.settled(), w.saves()], [false, 0]);
});

test('an older load that hangs doesn’t hold saves once the chat is there', async () => {
    const w = await openingPage();
    await w.startLoad();
    w.fill();
    await w.chatChanged();
    assert.strictEqual((await w.win.fetch(w.paths.save, post(w.paths.saveBody))).ok, true);
});

test('XHR saves (async and synchronous) are held and sendBeacon refused during the load', async () => {
    const w = await openingPage();
    await w.startLoad();
    for (const async of [true, false]) {
        const xhr = w.newXhr();
        xhr.open('POST', '/api/chats/save', async);
        xhr.send(saveBody());
        await flush();
        assert.strictEqual(xhr.sent, undefined);
    }
    assert.strictEqual(w.win.navigator.sendBeacon('/api/chats/save', saveBody()), false);
    assert.strictEqual(w.win.navigator.sendBeacon('/api/chats/save', loadBody(OTHER)), true);
    assert.strictEqual(w.win.navigator.sendBeacon('/api/settings/save', '{}'), true);
    await w.answerNext(Response.json(CHAT_FILE));
    w.fill();
    await w.chatChanged();
    assert.strictEqual(w.win.navigator.sendBeacon('/api/chats/save', saveBody()), true);
});

test('off mode: a save during the load is sent', async () => {
    const context = Object.assign(stContext(), { chat: [], chatMetadata: {} });
    const w = await holderPage({ context, storage: { 'tt-lease-tab-id': 'page-a', [STORAGE_KEYS.off]: '1' } });
    assert.strictEqual((await w.win.fetch('/api/chats/save', post(saveBody()))).ok, true);
});

test('the lease file isn’t touched by a hold, its end or its ways out; logs name no chat', async () => {
    const w = await openingPage();
    await w.startLoad();
    const uploads = w.harness.uploads.length;
    w.save();
    w.fireHeldTimers();
    await w.answerNext(Response.json(CHAT_FILE));
    w.fill();
    w.context.eventSource.emit('nothing');
    await flush();
    assert.strictEqual(w.harness.uploads.length, uploads);
    assert.doesNotMatch(JSON.stringify(w.logs), /Example|integrity":/);
});
