'use strict';

// Chat saves in order (spec E18): one save of a chat at a time, the newest waiting one goes out, a save
// that takes too long is cancelled once a newer one waits, and a read of a chat waits for its saves.
// Invented data.

const test = require('node:test');
const assert = require('node:assert');
const { chatRequestFacts, SAVE_BOUND_MS, SAVE_BOUND_MAX_MS, READ_AFTER_SAVE_MAX_MS, CHAT_LOAD_WAIT_MS } = require('../session-lease.js');
const { leaseFile, LEASE } = require('./helpers/fake-server.cjs');
const { createFakeWindow, flush, track } = require('./helpers/fake-window.cjs');

const SAVE = '/api/chats/save';
const GROUP_SAVE = '/api/chats/group/save';
const LOAD = '/api/chats/get';
const CHAT = { avatar_url: 'Example Character.png', file_name: 'Example Chat - 1' };
const OTHER = { avatar_url: 'Other Character.png', file_name: 'Other Chat' };

const post = (body, more) => Object.assign({ method: 'POST', body }, more);
const messages = (count) => Array.from({ length: count }, (_, i) => ({ name: 'User', is_user: true, mes: 'm' + i }));

/** A save's body: `count` messages of a chat. */
function saveBody(count, { chat = CHAT, integrity = 'slug-1', ...more } = {}) {
    return JSON.stringify({ ...chat, chat: [{ chat_metadata: integrity ? { integrity } : {} }, ...messages(count)], ...more });
}

const countOf = (body) => (typeof body === 'string' && body.startsWith('{') ? JSON.parse(body).chat.length - 1 : null);
const refused = () => Response.json({ error: 'integrity' }, { status: 400 });

/**
 * A holder page whose chat saves are answered by the test: `w.saves` in the order they reached the
 * server (`count`, `path`, `answer`, `fail`, `aborted`), other requests at once.
 */
async function page({ holdTimer = SAVE_BOUND_MS } = {}) {
    const w = createFakeWindow({ files: { [LEASE]: leaseFile({ holder: 'page-a' }) }, source: 'extension', holdTimer });
    w.saves = [];
    w.server.stResponder = (url, init) => {
        if (url !== SAVE && url !== GROUP_SAVE) return Response.json([]);
        return new Promise((resolve, reject) => {
            const save = { path: url, count: countOf(init.body), aborted: false };
            save.answer = (response = Response.json({ ok: true })) => { resolve(response); return flush(); };
            save.fail = () => { reject(new TypeError('Failed to fetch')); return flush(); };
            if (init.signal) {
                init.signal.addEventListener('abort', () => {
                    save.aborted = true;
                    reject(new DOMException('aborted', 'AbortError'));
                });
            }
            w.saves.push(save);
        });
    };
    w.install();
    await flush();
    w.save = (body, path = SAVE, more) => track(w.win.fetch(path, post(body, more)));
    w.counts = () => w.saves.map((s) => s.count);
    return w;
}

const okOf = (tracked) => tracked.settled() && tracked.result().value && tracked.result().value.ok;

test('facts: the chat of a save and of a load match; unreadable bodies are null', () => {
    const save = chatRequestFacts(SAVE, saveBody(1));
    assert.strictEqual(save.key, chatRequestFacts(LOAD, JSON.stringify(CHAT)).key);
    assert.deepStrictEqual([save.integrity, save.special], ['slug-1', false]);
    assert.notStrictEqual(save.key, chatRequestFacts(SAVE, saveBody(1, { chat: OTHER })).key);
    assert.strictEqual(chatRequestFacts(GROUP_SAVE, JSON.stringify({ id: 7, chat: [] })).key, chatRequestFacts('/api/chats/group/get', '{"id":"7"}').key);
    assert.strictEqual(chatRequestFacts(SAVE, saveBody(1, { force: true })).special, true);
    assert.strictEqual(chatRequestFacts(SAVE, saveBody(1, { new_chat: true })).special, true);
    for (const body of [undefined, new Uint8Array(2), 'x', '[]', '{}']) assert.strictEqual(chatRequestFacts(SAVE, body), null);
});

test('a newer save waits for the running one, then goes out', async () => {
    const w = await page();
    const a = w.save(saveBody(1));
    const b = w.save(saveBody(2));
    await flush();
    assert.deepStrictEqual(w.counts(), [1]);
    await w.saves[0].answer();
    assert.deepStrictEqual([okOf(a), b.settled()], [true, false]);
    assert.deepStrictEqual(w.counts(), [1, 2]);
    await w.saves[1].answer();
    assert.strictEqual(okOf(b), true);
});

test('of several waiting only the newest goes out; the others get its outcome, each its own answer', async () => {
    const w = await page();
    w.save(saveBody(1));
    const rest = [2, 3, 4].map((n) => w.save(saveBody(n)));
    await flush();
    await w.saves[0].answer();
    assert.deepStrictEqual(w.counts(), [1, 4]);
    assert.ok(rest.every((r) => !r.settled()));
    await w.saves[1].answer();
    assert.ok(rest.every(okOf));
    for (const r of rest) assert.deepStrictEqual(await r.result().value.json(), { ok: true });
});

test('saves of other chats, and of a group, don’t wait', async () => {
    const w = await page();
    w.save(saveBody(1));
    w.save(saveBody(2, { chat: OTHER }));
    w.save(saveBody(3, { chat: { id: 'Example Group Chat' } }), GROUP_SAVE);
    await flush();
    assert.deepStrictEqual(w.counts().sort(), [1, 2, 3]);
});

test('a group chat’s saves are ordered too', async () => {
    const w = await page();
    const chat = { id: 'Example Group Chat' };
    w.save(saveBody(1, { chat }), GROUP_SAVE);
    w.save(saveBody(2, { chat }), GROUP_SAVE);
    await flush();
    assert.deepStrictEqual(w.counts(), [1]);
    await w.saves[0].answer();
    assert.deepStrictEqual(w.counts(), [1, 2]);
});

test('force, new_chat, another or no integrity: never merged, sent in the order asked for', async () => {
    const w = await page();
    const all = [saveBody(1), saveBody(2, { force: true }), saveBody(3, { new_chat: true }), saveBody(4, { integrity: 'slug-2' }), saveBody(5, { integrity: null }), saveBody(6, { integrity: null })];
    for (const body of all) w.save(body);
    await flush();
    for (let i = 0; i < all.length; i++) {
        assert.deepStrictEqual(w.counts(), [1, 2, 3, 4, 5, 6].slice(0, i + 1));
        await w.saves[i].answer();
    }
});

test('an unreadable save waits for every chat, holds up every chat, and is never merged', async () => {
    const w = await page();
    w.save(saveBody(1));
    w.save(new Uint8Array(3));
    w.save(saveBody(2, { chat: OTHER }));
    await flush();
    assert.deepStrictEqual(w.counts(), [1]);
    await w.saves[0].answer();
    assert.deepStrictEqual(w.counts(), [1, null]);
    await w.saves[1].answer();
    assert.deepStrictEqual(w.counts(), [1, null, 2]);
});

test('the older one fails while a newer waits: not told yet, the newest counts for both', async () => {
    const w = await page();
    const a = w.save(saveBody(1));
    const b = w.save(saveBody(2));
    await flush();
    await w.saves[0].fail();
    assert.strictEqual(a.settled(), false);
    await w.saves[1].answer();
    assert.deepStrictEqual([okOf(a), okOf(b)], [true, true]);
});

test('an integrity refusal goes only to the newest; the older one gets an AbortError', async () => {
    const w = await page();
    const a = w.save(saveBody(1));
    const b = w.save(saveBody(2));
    await flush();
    await w.saves[0].answer(refused());
    assert.strictEqual(a.settled(), false, 'no pop-up for the older one');
    await w.saves[1].answer(refused());
    assert.strictEqual(a.result().error.name, 'AbortError');
    assert.strictEqual(b.result().value.status, 400);
    assert.deepStrictEqual(await b.result().value.json(), { error: 'integrity' });
});

test('any other failure of the newest is shared', async () => {
    const w = await page();
    const a = w.save(saveBody(1));
    const b = w.save(saveBody(2));
    const c = w.save(saveBody(3));
    await flush();
    await w.saves[0].answer();
    await w.saves[1].answer(Response.json({ error: 'x' }, { status: 500 }));
    assert.strictEqual(okOf(a), true);
    assert.deepStrictEqual([b, c].map((r) => r.result().value.status), [500, 500]);
    assert.deepStrictEqual(await b.result().value.json(), { error: 'x' });
});

test('a save alone is never cancelled, and its failure is its own', async () => {
    const w = await page();
    const a = w.save(saveBody(1));
    await flush();
    assert.strictEqual(w.heldTimers(), 0);
    await w.saves[0].answer(refused());
    assert.strictEqual(a.result().value.status, 400);
});

test('at the bound the older one is cancelled, the newest goes out and counts for both', async () => {
    const w = withLongTimers(await page());
    const a = w.save(saveBody(1));
    const b = w.save(saveBody(2));
    await flush();
    w.fireHeldTimers();
    await flush();
    assert.strictEqual(w.saves[0].aborted, true);
    assert.deepStrictEqual(w.counts(), [1, 2]);
    assert.strictEqual(a.settled(), false, 'no error for ST’s toast');
    await w.saves[1].answer();
    assert.deepStrictEqual([okOf(a), okOf(b)], [true, true]);
});

test('a save the waiting one doesn’t cover is cancelled only at the longest bound, with an AbortError', async () => {
    const w = withLongTimers(await page());
    const a = w.save(new Uint8Array(3));
    w.save(saveBody(2));
    await flush();
    assert.ok(w.delays.at(-1) > SAVE_BOUND_MAX_MS - 5000);
    w.fireHeldTimers();
    await flush();
    assert.strictEqual(a.result().error.name, 'AbortError');
    assert.deepStrictEqual(w.counts(), [null, 2]);
});

/** Catches the long timers (a bound, whatever part of it is left, or a read's limit) and records their delays. */
function withLongTimers(w) {
    w.delays = [];
    const timers = [];
    const original = w.win.setTimeout;
    w.win.setTimeout = (fn, ms) => {
        if (ms < SAVE_BOUND_MS - 5000) return original(fn, ms);
        w.delays.push(ms);
        timers.push(fn);
        return 1e9 + timers.length;
    };
    w.fireHeldTimers = () => { for (const fn of timers.splice(0)) fn(); };
    w.fireLastTimer = () => timers.pop()();
    return w;
}

test('the bound doubles after each cancel up to its maximum, and goes back after a save that worked', async () => {
    const w = withLongTimers(await page());
    const near = (ms) => { const got = w.delays.at(-1); assert.ok(got <= ms && got > ms - 5000, `${got} for ${ms}`); };
    w.save(saveBody(1));
    for (const [i, ms] of [SAVE_BOUND_MS, 2 * SAVE_BOUND_MS, SAVE_BOUND_MAX_MS, SAVE_BOUND_MAX_MS].entries()) {
        w.save(saveBody(i + 2));
        await flush();
        near(ms);
        w.fireHeldTimers();
        await flush();
    }
    await w.saves.at(-1).answer();
    w.save(saveBody(10));
    w.save(saveBody(11));
    await flush();
    near(SAVE_BOUND_MS);
});

test('another page took over while a save waited: held, never sent', async () => {
    const w = await page();
    w.save(saveBody(1));
    const b = w.save(saveBody(2));
    await flush();
    w.harness.setFile(LEASE, leaseFile({ holder: 'page-b.load', epoch: 9 }));
    await w.saves[0].answer();
    assert.deepStrictEqual(w.counts(), [1]);
    assert.strictEqual(b.settled(), false);
});

test('the lease is lost after the older one failed: it gets its own failure, the newest stays held', async () => {
    const w = await page();
    const a = w.save(saveBody(1));
    const b = w.save(saveBody(2));
    await flush();
    w.harness.setFile(LEASE, leaseFile({ holder: 'page-b.load', epoch: 9 }));
    await w.saves[0].answer(Response.json({ error: 'x' }, { status: 500 }));
    assert.strictEqual(a.result().value.status, 500);
    assert.strictEqual(b.settled(), false);
    assert.deepStrictEqual(w.counts(), [1]);
});

test('a reload ends the waiting saves, never sent', async () => {
    const w = await page();
    w.save(saveBody(1));
    const [b, c] = [w.save(saveBody(2)), w.save(saveBody(3))];
    await flush();
    w.harness.setFile(LEASE, leaseFile({ holder: 'page-b.load', epoch: 9 }));
    await w.win.fetch('/api/settings/save', post('{}', { signal: AbortSignal.timeout(20) })).catch(() => {});
    w.win.__ttLease.useHere();
    await flush(100);
    assert.strictEqual(w.win.location.reloads, 1);
    assert.deepStrictEqual([b, c].map((r) => r.result().error.name), ['AbortError', 'AbortError']);
    await w.saves[0].answer();
    assert.deepStrictEqual(w.counts(), [1]);
});

test('a caller’s own signal: a waiting save leaves the order, a running one is aborted', async () => {
    const w = await page();
    const [one, two] = [new AbortController(), new AbortController()];
    const a = w.save(saveBody(1), SAVE, { signal: one.signal });
    const b = w.save(saveBody(2), SAVE, { signal: two.signal });
    await flush();
    two.abort();
    await flush();
    assert.strictEqual(b.result().error.name, 'AbortError');
    one.abort();
    await flush();
    assert.strictEqual(a.result().error.name, 'AbortError');
    assert.strictEqual(w.saves[0].aborted, true);
    assert.deepStrictEqual(w.counts(), [1]);
});

test('the bound gets shorter when a save that covers the running one comes', async () => {
    const w = withLongTimers(await page());
    w.save(saveBody(1));
    w.save(saveBody(2, { force: true }));
    await flush();
    assert.ok(w.delays.at(-1) > SAVE_BOUND_MAX_MS - 5000);
    w.save(saveBody(3));
    await flush();
    assert.ok(w.delays.at(-1) <= SAVE_BOUND_MS);
});

test('a save of another chat that worked leaves a running save its longer bound', async () => {
    const w = withLongTimers(await page());
    w.save(saveBody(1));
    w.save(saveBody(2));
    await flush();
    w.fireHeldTimers();
    await flush();
    w.save(saveBody(3));
    w.save(saveBody(1, { chat: OTHER }));
    await flush();
    await w.saves.at(-1).answer();
    assert.ok(w.delays.at(-1) > 2 * SAVE_BOUND_MS - 5000);
});

test('a signal that is already aborted: never sent', async () => {
    const w = await page();
    const a = w.save(saveBody(1), SAVE, { signal: AbortSignal.abort() });
    await flush();
    assert.strictEqual(a.result().error.name, 'AbortError');
    assert.deepStrictEqual(w.counts(), []);
});

test('a read of the chat waits for its saves, one of another chat doesn’t', async () => {
    const w = await page({ holdTimer: READ_AFTER_SAVE_MAX_MS });
    w.save(saveBody(1));
    w.save(saveBody(2));
    await flush();
    const mine = track(w.win.fetch(LOAD, post(JSON.stringify(CHAT))));
    const other = track(w.win.fetch(LOAD, post(JSON.stringify(OTHER))));
    await flush();
    assert.deepStrictEqual([mine.settled(), other.settled()], [false, true]);
    await w.saves[0].answer();
    assert.strictEqual(mine.settled(), false, 'the waiting save goes first');
    await w.saves[1].answer();
    assert.strictEqual(mine.settled(), true);
});

test('a waiting read its caller aborts stops waiting (the browser then rejects it)', async () => {
    const w = await page();
    w.save(saveBody(1));
    await flush();
    const caller = new AbortController();
    const read = track(w.win.fetch(LOAD, { ...post(JSON.stringify(CHAT)), signal: caller.signal }));
    await flush();
    assert.strictEqual(read.settled(), false);
    caller.abort();
    await flush();
    assert.strictEqual(read.settled(), true);
});

test('a read goes on at its own limit; no save is cancelled for it, a waiting one still goes out', async () => {
    const w = withLongTimers(await page());
    w.save(saveBody(1));
    w.save(saveBody(2));
    await flush();
    const read = track(w.win.fetch(LOAD, post(JSON.stringify(CHAT))));
    await flush();
    assert.strictEqual(w.delays.at(-1), READ_AFTER_SAVE_MAX_MS);
    assert.strictEqual(read.settled(), false);
    w.fireLastTimer();
    await flush();
    assert.strictEqual(read.settled(), true);
    assert.deepStrictEqual([w.saves[0].aborted, w.counts()], [false, [1]]);
    await w.saves[0].answer();
    assert.deepStrictEqual(w.counts(), [1, 2]);
});

test('a read behind a single save: at its limit it goes on, that save is not cancelled', async () => {
    const w = withLongTimers(await page());
    const a = w.save(saveBody(1));
    await flush();
    const read = track(w.win.fetch(LOAD, post(JSON.stringify(CHAT))));
    await flush();
    assert.strictEqual(w.delays.length, 1, 'only the read has a limit');
    w.fireHeldTimers();
    await flush();
    assert.deepStrictEqual([read.settled(), w.saves[0].aborted], [true, false]);
    await w.saves[0].answer();
    assert.strictEqual(okOf(a), true);
});

test('XHR saves take their turn; a synchronous one is held and a beacon refused meanwhile', async () => {
    const w = await page();
    w.save(saveBody(1));
    await flush();
    const later = w.newXhr();
    later.open('POST', SAVE, true);
    later.send(saveBody(2));
    const sync = w.newXhr();
    sync.open('POST', SAVE, false);
    sync.send(saveBody(3));
    await flush();
    assert.deepStrictEqual([later.sent, sync.sent], [undefined, undefined]);
    assert.strictEqual(w.win.navigator.sendBeacon(SAVE, saveBody(4)), false);
    await w.saves[0].answer();
    assert.strictEqual(later.sent, true);
    const next = w.save(saveBody(5));
    await flush();
    assert.deepStrictEqual(w.counts(), [1], 'waits for the XHR');
    later.fire('loadend');
    await flush();
    assert.deepStrictEqual(w.counts(), [1, 5]);
    await w.saves[1].answer();
    assert.strictEqual(okOf(next), true);
});

/** ST's context with the open chat; `emptied` as ST leaves it while it loads. */
function openChat(w) {
    const st = { chat: messages(2), chatMetadata: { integrity: 'slug-1' } };
    w.win.SillyTavern = {
        getContext: () => ({
            characters: [{ avatar: CHAT.avatar_url, chat: CHAT.file_name }], characterId: 0, groupId: null,
            getCurrentChatId: () => CHAT.file_name, chat: st.chat, chatMetadata: st.chatMetadata,
        }),
    };
    st.empty = () => { st.chat = []; };
    st.arrive = () => { st.chat = messages(3); st.chatMetadata = { integrity: 'slug-1' }; };
    return st;
}

test('a re-read waiting behind a save, and a save held for that re-read: neither waits for the other', async () => {
    const w = await page({ holdTimer: CHAT_LOAD_WAIT_MS });
    const st = openChat(w);
    w.save(saveBody(3));
    await flush();
    st.empty();
    const read = track(w.win.fetch(LOAD, post(JSON.stringify(CHAT))).then((r) => r.json()));
    const typed = w.save(saveBody(1));
    await flush();
    assert.deepStrictEqual([read.settled(), typed.settled()], [false, false]);
    w.fireHeldTimers();
    const state = () => w.events.filter((e) => e.type === 'leaseState').at(-1);
    assert.strictEqual(state().reason, 'chatNotLoaded', 'the ways out show during the wait');
    await w.saves[0].answer();
    assert.strictEqual(read.settled(), true);
    st.arrive();
    await flush(200);
    assert.strictEqual(typed.result().error.name, 'AbortError');
    assert.deepStrictEqual(w.counts(), [3], 'the save of the emptied chat was never sent');
    assert.strictEqual(state().state, 'holder', 'the overlay goes away by itself');
});

test('Refresh works while a re-read waits behind a save', async () => {
    const w = await page({ holdTimer: CHAT_LOAD_WAIT_MS });
    const st = openChat(w);
    w.save(saveBody(3));
    await flush();
    st.empty();
    track(w.win.fetch(LOAD, post(JSON.stringify(CHAT))));
    const typed = w.save(saveBody(1));
    await flush();
    w.fireHeldTimers();
    assert.strictEqual(w.win.__ttLease.refresh(), true);
    await flush();
    assert.strictEqual(typed.result().error.name, 'AbortError');
    assert.strictEqual(w.win.location.reloads, 1);
});

test('logs name paths only', async () => {
    const w = await page();
    const lines = [];
    for (const level of ['info', 'warn', 'error', 'log', 'debug']) w.win.console[level] = (...args) => lines.push(JSON.stringify(args));
    w.save(saveBody(1));
    w.save(saveBody(2));
    track(w.win.fetch(LOAD, post(JSON.stringify(CHAT))));
    await flush();
    assert.ok(lines.some((l) => l.includes('waits')));
    assert.ok(!lines.join().includes('Example'));
});
