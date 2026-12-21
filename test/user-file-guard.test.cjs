'use strict';

// The user-file guard (spec E17): when this page's read of a user file fails, an upload of that file
// is held until a reload, shown as `fileNotLoaded` while the page stays holder in the lease file.
// Modeled on Memory Books' loaders (read, and on any failure upload defaults). Invented data only.

const test = require('node:test');
const assert = require('node:assert');
const { userFileName, uploadName, isUpload, UNKNOWN_FILE, STORAGE_KEYS, ACTION } = require('../session-lease.js');
const { leaseFile, LEASE } = require('./helpers/fake-server.cjs');
const { createFakeWindow, flush, track } = require('./helpers/fake-window.cjs');

const FILE = 'example-prompts.json';
const OTHER_FILE = 'example-other.json';
const CUSTOM = JSON.stringify({ version: 1, overrides: { custom: { prompt: 'An invented custom prompt.' } } });
const DEFAULTS = { version: 1, overrides: { builtin: { prompt: 'An invented default prompt.' } } };

const post = (body) => ({ method: 'POST', body });
const uploadBody = (name = FILE, doc = DEFAULTS) => JSON.stringify({ name, data: Buffer.from(JSON.stringify(doc)).toString('base64') });

/**
 * A holder page whose user-file reads of FILE / OTHER_FILE are answered by `w.answers[name]` when set
 * (else the fake server's files), and whose uploads reach the fake server.
 * @returns {object} The fake window.
 */
async function holderPage({ storage } = {}) {
    const w = createFakeWindow({ files: { [LEASE]: leaseFile({ holder: 'page-a' }), [FILE]: CUSTOM, [OTHER_FILE]: CUSTOM }, storage });
    w.answers = {};
    const serverFetch = w.harness.fetch;
    w.harness.fetch = (url, init = {}) => {
        const name = Object.keys(w.answers).find((n) => String(url).endsWith('/user/files/' + n) || String(url).endsWith('/user/files/' + encodeURIComponent(n)));
        if (name && String(init.method || 'GET').toUpperCase() === 'GET') return Promise.resolve().then(() => w.answers[name](url, init));
        return serverFetch(url, init);
    };
    w.logs = [];
    w.win.console.warn = (prefix, message, details) => { w.logs.push({ message, details }); };
    w.install();
    await flush();
    return w;
}

/** A read as Memory Books' loaders do it (text, then JSON.parse); resolves to 'ok' or 'failed'. */
async function read(w, path = '/user/files/' + FILE) {
    try {
        const response = await w.win.fetch(path, { method: 'GET' });
        if (!response.ok) return 'failed';
        JSON.parse(await response.text());
        return 'ok';
    } catch (error) {
        return 'failed';
    }
}

const upload = (w, name = FILE, path = '/api/files/upload') => track(w.win.fetch(path, post(uploadBody(name))));
const uploadsOf = (w, name = FILE) => w.harness.uploads.filter((u) => u.name === name).length;
const fileNotLoadedReports = (w) => w.events.filter((e) => e.type === 'leaseState' && e.reason === 'fileNotLoaded');

const FAILURES = {
    network: () => { throw new TypeError('Failed to fetch'); },
    500: () => new Response('error', { status: 500 }),
    502: () => new Response('Bad Gateway', { status: 502 }),
    503: () => new Response('Service Unavailable', { status: 503 }),
    429: () => new Response('Too Many Requests', { status: 429 }),
    401: () => new Response('Unauthorized', { status: 401 }),
    'a body that breaks off': () => new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode('{"version":1,"overr'));
            controller.error(new TypeError('network error'));
        },
    }), { status: 200 }),
};

test('userFileName: the decoded, lower-case name after /user/files/, behind a proxy prefix too', () => {
    assert.strictEqual(userFileName('/user/files/example-prompts.json'), 'example-prompts.json');
    assert.strictEqual(userFileName('/st/user/files/example-prompts.json'), 'example-prompts.json');
    assert.strictEqual(userFileName('/user/files/example%20prompts.json'), 'example prompts.json');
    assert.strictEqual(userFileName('/user/files/example%2dprompts.json'), 'example-prompts.json');
    assert.strictEqual(userFileName('/user/files/%e0%a4%a'), UNKNOWN_FILE, 'undecodable');
    assert.strictEqual(userFileName('/user/files'), null);
    assert.strictEqual(userFileName('/user/images/example.png'), null);
    assert.strictEqual(userFileName('/api/files/upload'), null);
});

test('uploadName: the JSON body’s name, lower-case; anything else is null', () => {
    assert.strictEqual(uploadName(uploadBody('Example-Prompts.json')), 'example-prompts.json');
    for (const body of [undefined, null, 'not json', '[1]', '{"name":3}', '{}', new Uint8Array(2)]) {
        assert.strictEqual(uploadName(body), null, String(body));
    }
    assert.strictEqual(isUpload('/api/files/upload'), true);
    assert.strictEqual(isUpload('/st/api/files/upload'), true);
    assert.strictEqual(isUpload('/api/files/delete'), false);
});

for (const [name, answer] of Object.entries(FAILURES)) {
    test(`failed read (${name}), then an upload of the same file: held, never sent, fileNotLoaded once`, async () => {
        const w = await holderPage();
        w.answers[FILE] = answer;
        assert.strictEqual(await read(w), 'failed');
        const leaseWrites = w.harness.leaseUploads().length;
        const first = upload(w);
        const second = upload(w);
        await flush();
        assert.strictEqual(first.settled(), false);
        assert.strictEqual(second.settled(), false);
        assert.strictEqual(uploadsOf(w), 0, 'never sent');
        assert.strictEqual(w.harness.server.files.get(FILE), CUSTOM, 'the file is unchanged');
        const reports = fileNotLoadedReports(w);
        assert.strictEqual(reports.length, 1);
        assert.deepStrictEqual([reports[0].state, reports[0].actions], ['parked', [ACTION.refresh, ACTION.turnOffProtection]]);
        assert.strictEqual(reports[0].epoch, 4, 'still the epoch it holds');
        assert.strictEqual(w.harness.leaseUploads().length, leaseWrites, 'the lease file isn’t touched');
        assert.strictEqual(w.harness.leaseFile().holder.startsWith('page-a.'), true, 'still holder in the file');
        const logged = w.logs.filter((l) => /^(user file|upload)/.test(l.message));
        assert.deepStrictEqual(logged.map((l) => l.message), ['user file read failed', 'upload held: file didn\'t load', 'upload held: file didn\'t load']);
        assert.deepStrictEqual(Object.keys(logged[0].details).sort(), ['path', 'why']);
        assert.match(logged[0].details.why, name === 'network' || name === 'a body that breaks off' ? /^network$/ : /^status \d{3}$/);
        assert.ok(!JSON.stringify(w.logs).includes('invented'), 'no content in the logs');
    });
}

test('a 404 read (a missing file) doesn’t mark: Memory Books’ first run creates it', async () => {
    const w = await holderPage();
    w.harness.server.files.delete(FILE);
    assert.strictEqual(await read(w), 'failed');
    assert.strictEqual((await w.win.fetch('/api/files/upload', post(uploadBody()))).ok, true);
    assert.strictEqual(uploadsOf(w), 1);
    assert.strictEqual(fileNotLoadedReports(w).length, 0);
});

test('a successful read, then an upload: sent', async () => {
    const w = await holderPage();
    assert.strictEqual(await read(w), 'ok');
    assert.strictEqual((await w.win.fetch('/api/files/upload', post(uploadBody()))).ok, true);
    assert.deepStrictEqual(w.events.filter((e) => e.type === 'leaseState').map((e) => e.state), ['holder']);
});

test('failed read, then a successful read, then an upload: sent', async () => {
    const w = await holderPage();
    w.answers[FILE] = FAILURES[500];
    await read(w);
    delete w.answers[FILE];
    assert.strictEqual(await read(w), 'ok');
    assert.strictEqual((await w.win.fetch('/api/files/upload', post(uploadBody()))).ok, true);
    assert.strictEqual(fileNotLoadedReports(w).length, 0);
});

test('a held upload stays held after a later successful read, and later uploads of the file too; Refresh doesn’t abort it', async () => {
    const w = await holderPage();
    w.answers[FILE] = FAILURES.network;
    await read(w);
    const held = upload(w);
    await flush();
    delete w.answers[FILE];
    assert.strictEqual(await read(w), 'ok');
    const later = upload(w);
    await flush();
    assert.strictEqual(later.settled(), false, 'the page stays guarded until a reload');
    assert.strictEqual(uploadsOf(w), 0);
    assert.strictEqual(w.win.__ttLease.refresh(), true);
    await flush();
    assert.strictEqual(w.win.location.reloads, 1);
    assert.strictEqual(held.settled(), false, 'held uploads aren’t aborted before a reload (only chat saves are)');
    assert.strictEqual(uploadsOf(w), 0);
});

test('a failed read of one file doesn’t hold an upload of another', async () => {
    const w = await holderPage();
    w.answers[FILE] = FAILURES[502];
    await read(w);
    assert.strictEqual((await w.win.fetch('/api/files/upload', post(uploadBody(OTHER_FILE)))).ok, true);
    const held = upload(w);
    await flush();
    assert.strictEqual(held.settled(), false);
    assert.strictEqual((await w.win.fetch('/api/files/upload', post(uploadBody(OTHER_FILE)))).ok, true, 'still sent after one was held');
    assert.strictEqual(uploadsOf(w, OTHER_FILE), 2);
});

test('other requests pass while a file is marked and after an upload was held', async () => {
    const w = await holderPage();
    w.answers[FILE] = FAILURES[500];
    await read(w);
    assert.strictEqual((await w.win.fetch('/api/settings/save', post('{}'))).ok, true, 'before an upload is held');
    upload(w);
    await flush();
    assert.strictEqual((await w.win.fetch('/api/settings/save', post('{}'))).ok, true, 'after');
    assert.strictEqual((await w.win.fetch('/api/chats/save', post('{}'))).ok, true, 'a chat save');
    assert.strictEqual(await read(w, '/user/files/' + OTHER_FILE), 'ok', 'a read');
});

test('an aborted read, or one failing while the page unloads, doesn’t mark', async () => {
    const w = await holderPage();
    w.answers[FILE] = () => { throw new DOMException('aborted', 'AbortError'); };
    assert.strictEqual(await read(w), 'failed');
    let fail;
    w.answers[FILE] = () => new Promise((resolve, reject) => { fail = reject; });
    const pending = read(w);
    await flush();
    w.fire('pagehide');
    fail(new TypeError('Failed to fetch'));
    assert.strictEqual(await pending, 'failed');
    w.fire('pageshow');
    assert.strictEqual((await w.win.fetch('/api/files/upload', post(uploadBody()))).ok, true);
});

test('an upload body that isn’t a JSON string with a name: held while any file is marked, sent otherwise', async () => {
    const w = await holderPage();
    const serverFetch = w.harness.fetch;
    let unreadableSent = 0;
    w.harness.fetch = (url, init = {}) => {
        if (url === '/api/files/upload' && uploadName(init.body) === null) { unreadableSent++; return Promise.resolve(Response.json({})); }
        return serverFetch(url, init);
    };
    assert.strictEqual((await w.win.fetch('/api/files/upload', post('not json'))).ok, true);
    assert.strictEqual(unreadableSent, 1, 'nothing marked: sent');
    w.answers[OTHER_FILE] = FAILURES[500];
    await read(w, '/user/files/' + OTHER_FILE);
    for (const body of ['not json', '{"data":"e30="}', new Uint8Array(2), undefined]) {
        const held = track(w.win.fetch('/api/files/upload', post(body)));
        await flush();
        assert.strictEqual(held.settled(), false, String(body));
    }
    assert.strictEqual(unreadableSent, 1);
    const request = track(w.win.fetch(new Request('http://localhost/api/files/upload', { method: 'POST', body: uploadBody() })));
    await flush();
    assert.strictEqual(request.settled(), false, 'a Request’s body can’t be read');
    delete w.answers[OTHER_FILE];
    assert.strictEqual(await read(w, '/user/files/' + OTHER_FILE), 'ok');
    const after = upload(w, OTHER_FILE);
    await flush();
    assert.strictEqual(after.settled(), false, 'an upload with an unreadable name was held: no mark clears');
});

test('a percent-encoded read path matches the plain upload name; names compare lower-case', async () => {
    const w = await holderPage();
    w.answers['example prompts.json'] = FAILURES[503];
    assert.strictEqual(await read(w, '/user/files/example%20prompts.json'), 'failed');
    const held = upload(w, 'Example Prompts.json');
    await flush();
    assert.strictEqual(held.settled(), false);
});

test('an undecodable read path that fails holds every upload', async () => {
    const w = await holderPage();
    const serverFetch = w.harness.fetch;
    w.harness.fetch = (url, init) => (String(url).includes('%e0') ? Promise.reject(new TypeError('Failed to fetch')) : serverFetch(url, init));
    assert.strictEqual(await read(w, '/user/files/%e0%a4%a'), 'failed');
    const held = upload(w, OTHER_FILE);
    await flush();
    assert.strictEqual(held.settled(), false);
});

test('behind a reverse-proxy prefix: the read and the upload still match', async () => {
    const w = await holderPage();
    const serverFetch = w.harness.fetch;
    const reached = [];
    w.harness.fetch = (url, init = {}) => {
        if (url === '/st/user/files/' + FILE) return Promise.resolve(new Response('error', { status: 500 }));
        if (url === '/st/api/files/upload') { reached.push(url); return Promise.resolve(Response.json({})); }
        return serverFetch(url, init);
    };
    assert.strictEqual(await read(w, '/st/user/files/' + FILE), 'failed');
    const held = upload(w, FILE, '/st/api/files/upload');
    await flush();
    assert.strictEqual(held.settled(), false);
    assert.deepStrictEqual(reached, []);
});

test('chatNotLoaded and fileNotLoaded together: chatNotLoaded is shown', async () => {
    const w = await holderPage();
    w.answers[FILE] = FAILURES[500];
    await read(w);
    upload(w);
    await flush();
    assert.strictEqual(fileNotLoadedReports(w).length, 1);
    w.win.SillyTavern = { getContext: () => ({ characters: [{ avatar: 'Example Character.png', chat: 'Example Chat' }], characterId: 0, groupId: null, getCurrentChatId: () => 'Example Chat' }) };
    w.harness.server.stResponder = () => new Response('error', { status: 500 });
    await w.win.fetch('/api/chats/get', post(JSON.stringify({ file_name: 'Example Chat', avatar_url: 'Example Character.png' })));
    w.harness.server.stResponder = null;
    track(w.win.fetch('/api/chats/save', post('{}')));
    await flush();
    const last = w.events.filter((e) => e.type === 'leaseState').at(-1);
    assert.deepStrictEqual([last.state, last.reason, last.actions], ['parked', 'chatNotLoaded', [ACTION.refresh, ACTION.turnOffProtection]]);
});

test('off mode: no guard, the upload is sent', async () => {
    const w = await holderPage({ storage: { 'tt-lease-tab-id': 'page-a', [STORAGE_KEYS.off]: '1' } });
    w.answers[FILE] = FAILURES.network;
    assert.strictEqual(await read(w), 'failed');
    assert.strictEqual((await w.win.fetch('/api/files/upload', post(uploadBody()))).ok, true);
    assert.strictEqual(uploadsOf(w), 1);
    assert.strictEqual(fileNotLoadedReports(w).length, 0);
});

test('a synchronous XHR upload is held and an upload beacon refused while a file is marked', async () => {
    const w = await holderPage();
    assert.strictEqual(w.win.navigator.sendBeacon('/api/files/upload', uploadBody()), true, 'nothing marked');
    w.answers[FILE] = FAILURES[500];
    await read(w);
    const xhr = w.newXhr();
    xhr.open('POST', '/api/files/upload', false);
    xhr.send(uploadBody());
    assert.strictEqual(xhr.sent, undefined, 'a synchronous upload of the marked file is held');
    const own = w.newXhr();
    own.open('POST', '/api/files/upload', true);
    own.send(uploadBody());
    await flush();
    assert.strictEqual(own.sent, undefined, 'an async XHR upload of the marked file is held');
    assert.strictEqual(w.win.navigator.sendBeacon('/api/files/upload', uploadBody(OTHER_FILE)), false);
    assert.strictEqual(w.win.navigator.sendBeacon('/api/settings/save', '{}'), true);
    assert.strictEqual(fileNotLoadedReports(w).length, 1);
});

test('XHR reads of a user file mark and clear like fetch reads; a 404 or an abort doesn’t mark', async () => {
    const w = await holderPage();
    const xhrRead = (status, event = 'load') => {
        const xhr = w.newXhr();
        xhr.open('GET', '/user/files/' + FILE, true);
        xhr.send();
        return flush().then(() => {
            xhr.status = status;
            xhr.fire(event);
        });
    };
    await xhrRead(404);
    await xhrRead(0, 'abort');
    assert.strictEqual((await w.win.fetch('/api/files/upload', post(uploadBody()))).ok, true);
    await xhrRead(500);
    await xhrRead(200);
    assert.strictEqual((await w.win.fetch('/api/files/upload', post(uploadBody()))).ok, true, 'cleared by a successful read');
    await xhrRead(0, 'error');
    const held = upload(w);
    await flush();
    assert.strictEqual(held.settled(), false);
});

test('fileNotLoaded offers Turn off protection (reloads) but not Use here or Take over anyway', async () => {
    const w = await holderPage();
    w.answers[FILE] = FAILURES[500];
    await read(w);
    upload(w);
    await flush();
    assert.deepStrictEqual(await w.win.__ttLease.useHere(), undefined);
    assert.deepStrictEqual(await w.win.__ttLease.takeOverAnyway(), undefined);
    assert.strictEqual(w.win.location.reloads, 0);
    assert.strictEqual(w.win.__ttLease.turnOffProtection(), true);
    await flush();
    assert.strictEqual(w.win.location.reloads, 1);
    assert.strictEqual(w.win.sessionStorage.map.get(STORAGE_KEYS.off), '1');
});

test('a parked page holds the reads themselves: nothing fails, nothing marks', async () => {
    const w = createFakeWindow({ files: { [LEASE]: leaseFile({ holder: 'page-b' }), [FILE]: CUSTOM } });
    w.install();
    await flush();
    const pending = track(w.win.fetch('/user/files/' + FILE));
    await flush();
    assert.strictEqual(pending.settled(), false);
    assert.deepStrictEqual(w.events.filter((e) => e.type === 'leaseState').map((e) => e.reason), ['held']);
});
