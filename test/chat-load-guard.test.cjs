'use strict';

// The chat-load guard (spec E16): a failed load of the open chat holds every chat save until a reload,
// shown as `chatNotLoaded` while the page stays holder in the lease file. Invented data only.

const test = require('node:test');
const assert = require('node:assert');
const { isOpenChatLoad, isChatLoad, STORAGE_KEYS, ACTION } = require('../session-lease.js');
const { leaseFile, LEASE } = require('./helpers/fake-server.cjs');
const { createFakeWindow, flush, track } = require('./helpers/fake-window.cjs');

const CHARACTER = Object.freeze({ avatar: 'Example Character.png', chat: 'Example Chat' });
const OTHER = Object.freeze({ avatar: 'Other Character.png', chat: 'Other Chat' });
const GROUP_CHAT = 'Example Group Chat';

/** ST's context with a character chat open (or a group chat with `group`). */
function stContext({ group = false } = {}) {
    const characters = [Object.assign({}, CHARACTER), Object.assign({}, OTHER)];
    return {
        characters,
        characterId: group ? undefined : 0,
        groupId: group ? 'example-group' : null,
        getCurrentChatId: () => (group ? GROUP_CHAT : characters[0].chat),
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
async function holderPage({ group = false, storage, context = stContext({ group }) } = {}) {
    const w = createFakeWindow({ files: { [LEASE]: leaseFile({ holder: 'page-a' }) }, storage });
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
