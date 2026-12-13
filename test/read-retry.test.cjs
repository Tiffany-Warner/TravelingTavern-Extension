'use strict';

// The lease read retry (spec E2): a read that can't reach ST (network error, timeout) is tried
// again every 2 s for 20 s in all; anything ST answered decides at once. Requests stay held while a read retries.

const test = require('node:test');
const assert = require('node:assert');
const { READ_BUDGET_MS, READ_RETRY_DELAY_MS, READ_RETRY_TIMEOUT_MS } = require('../session-lease.js');
const { createHarness, leaseFile, markerFile, LEASE, MARKER } = require('./helpers/fake-server.cjs');
const { flush, track } = require('./helpers/fake-window.cjs');

const SAVE = ['/api/chats/save', 'POST'];

/** A page that holds the lease, with the recorders' counts taken after its start. */
async function holderHarness() {
    const h = createHarness({ files: { [LEASE]: leaseFile({ holder: 'page-a', epoch: 3 }) } });
    assert.strictEqual((await h.lease.start()).status, 'holder');
    h.sleeps.length = 0;
    h.server.leaseReads = 0;
    return h;
}

/** A gate for the first retry's delay: the read stays between two attempts until `open()`. */
function gateRetryDelay(h) {
    let open;
    const gate = new Promise((resolve) => { open = resolve; });
    h.server.sleepGate = (ms) => (ms === READ_RETRY_DELAY_MS ? gate : null);
    return () => { h.server.sleepGate = null; open(); };
}

/** Every request fails at once until `ms` of the pages' clock have passed. */
function offlineFor(h, ms) {
    const until = h.now() + ms;
    h.server.offline = true;
    h.server.onSleep = () => { if (h.now() >= until) h.server.offline = false; };
}

/** Fires each attempt's bound as it comes up, until the call settles; returns its value and the bounds. */
async function throughHang(h, promise) {
    const tracked = track(promise);
    const bounds = [];
    for (let i = 0; i < 20; i++) {
        await flush(5);
        if (tracked.settled()) return { value: tracked.result().value, bounds };
        bounds.push(...h.pendingBounds());
        h.fireTimeouts();
    }
    throw new Error('did not settle');
}

const retryLogs = (h) => h.logs.filter((l) => l.message === 'lease read retry').map((l) => l.details);

test('the bounds: 20 s in all, 2 s before each retry, 5 s per retry', () => {
    assert.deepStrictEqual([READ_BUDGET_MS, READ_RETRY_DELAY_MS, READ_RETRY_TIMEOUT_MS], [20000, 2000, 5000]);
});

test('network error, then an answer: the holder’s check passes, no park; logged with file, attempt and why only', async () => {
    const h = await holderHarness();
    h.server.dropLeaseReads = 1;
    assert.strictEqual(await h.lease.gate(...SAVE), 'send');
    assert.strictEqual(h.lease.status().phase, 'holder');
    assert.deepStrictEqual(h.sleeps, [2000]);
    assert.deepStrictEqual(retryLogs(h), [{ name: LEASE, attempt: 2, why: 'network' }]);
});

test('reads fail at once for 3 s and for 15 s: stays holder, the request goes out', async () => {
    for (const [ms, after] of [[3000, 4000], [15000, 16000]]) {
        const h = await holderHarness();
        const startedAt = h.now();
        offlineFor(h, ms);
        assert.strictEqual(await h.lease.gate(...SAVE), 'send', `${ms} ms`);
        assert.strictEqual(h.lease.status().phase, 'holder');
        assert.strictEqual(h.now() - startedAt, after);
    }
});

test('reads fail at once for 25 s: parks as unreadable at 20 s with every way out', async () => {
    const h = await holderHarness();
    const startedAt = h.now();
    offlineFor(h, 25000);
    assert.strictEqual(await h.lease.gate(...SAVE), 'hold');
    assert.strictEqual(h.now() - startedAt, 20000);
    assert.strictEqual(h.lease.status().reason, 'unreadable');
    assert.deepStrictEqual(h.lease.actions(), ['useHere', 'refresh', 'takeOverAnyway', 'turnOffProtection']);
    assert.strictEqual(retryLogs(h).length, 9, 'retries at 2, 4 … 18 s');
});

test('a server that hangs for 12 s: the first attempt times out, the retry is answered, stays holder', async () => {
    const h = await holderHarness();
    const startedAt = h.now();
    h.server.hangLeaseReads = 1;
    assert.deepStrictEqual(await throughHang(h, h.lease.gate(...SAVE)), { value: 'send', bounds: [10000] });
    assert.strictEqual(h.now() - startedAt, 12000);
    assert.strictEqual(h.lease.status().phase, 'holder');
    assert.strictEqual(h.pendingTimeouts(), 0);
});

test('a server that hangs for 30 s: bounds 10 s, 5 s, then the 1 s left; parks as unreadable at 20 s', async () => {
    const h = await holderHarness();
    const startedAt = h.now();
    h.server.hangLeaseReads = 10;
    assert.deepStrictEqual(await throughHang(h, h.lease.gate(...SAVE)), { value: 'hold', bounds: [10000, 5000, 1000] });
    assert.strictEqual(h.now() - startedAt, 20000);
    assert.strictEqual(h.lease.status().reason, 'unreadable');
    assert.deepStrictEqual(retryLogs(h).map((d) => [d.attempt, d.why]), [[2, 'timeout'], [3, 'timeout']]);
});

test('a page frozen during a read, or a clock set back: still retries, still bounded', async () => {
    for (const jump of [600000, -600000]) {
        const h = await holderHarness();
        h.server.hangLeaseReads = 1;
        const verdict = track(h.lease.gate(...SAVE));
        await flush(5);
        h.advance(jump);
        h.fireTimeouts();
        await flush(5);
        assert.strictEqual(verdict.result().value, 'send', `clock moved by ${jump} ms`);
        h.server.offline = true;
        h.server.onSleep = () => h.advance(-5000);
        assert.strictEqual(await h.lease.gate(...SAVE), 'hold', 'gives up even while the clock runs backwards');
    }
});

test('anything ST answered is not retried: 404, 401, 403, 500, a damaged file', async () => {
    const cases = { 404: 'missing', 401: 'unreadable', 403: 'unreadable', 500: 'unreadable' };
    for (const [status, kind] of Object.entries(cases)) {
        const h = await holderHarness();
        h.server.readStatus.set(LEASE, Number(status));
        assert.strictEqual((await h.lease.readLease()).kind, kind, `status ${status}`);
        assert.deepStrictEqual([h.server.leaseReads, h.sleeps.length], [1, 0], `status ${status}`);
    }
    const h = await holderHarness();
    h.setFile(LEASE, '{"format": 1, "hol');
    assert.strictEqual((await h.lease.readLease()).damaged, true);
    assert.deepStrictEqual([h.server.leaseReads, h.sleeps.length], [1, 0]);
});

test('a retry answered with an error status ends the retries', async () => {
    const h = await holderHarness();
    h.server.dropLeaseReads = 1;
    h.server.failLeaseReads = 1;
    assert.deepStrictEqual(await h.lease.readLease(), { kind: 'unreadable', why: 'status 500' });
    assert.strictEqual(h.server.leaseReads, 2);
});

test('the release marker’s read retries too', async () => {
    const h = createHarness({ files: { [MARKER]: markerFile() } });
    h.server.offline = true;
    h.server.onSleep = () => { h.server.offline = false; };
    assert.strictEqual((await h.lease.readMarker()).kind, 'ok');
    assert.deepStrictEqual(retryLogs(h), [{ name: MARKER, attempt: 2, why: 'network' }]);
});

test('a request waits while the check retries, and goes out only after a good read', async () => {
    const h = await holderHarness();
    const open = gateRetryDelay(h);
    h.server.dropLeaseReads = 1;
    const verdict = track(h.lease.gate(...SAVE));
    await flush(5);
    assert.strictEqual(verdict.settled(), false, 'held between the attempts');
    assert.strictEqual(h.lease.status().phase, 'holder', 'not parked while retrying');
    open();
    await flush(5);
    assert.strictEqual(verdict.result().value, 'send');
});

test('the pair rule decides after a retried read: another page claimed meanwhile → lost', async () => {
    const h = await holderHarness();
    h.server.dropLeaseReads = 1;
    h.server.onSleep = () => h.setFile(LEASE, leaseFile({ holder: 'page-b', epoch: 5 }));
    assert.strictEqual(await h.lease.gate(...SAVE), 'hold');
    assert.strictEqual(h.lease.status().reason, 'lost');
});

test('a retrying check keeps its place in the write queue: no write cuts in', async () => {
    const h = await holderHarness();
    const writes = h.leaseUploads().length;
    const open = gateRetryDelay(h);
    h.server.dropLeaseReads = 1;
    const check = track(h.lease.checkHolder());
    const write = track(h.lease.recordChat({ avatar: 'Example Character.png', chatFile: 'Another Chat' }));
    await flush(5);
    assert.strictEqual(h.leaseUploads().length, writes, 'the write waits for the check');
    open();
    await flush(5);
    assert.strictEqual(check.result().value, true);
    assert.strictEqual(write.result().value.status, 'written');
    assert.strictEqual(h.leaseUploads().length, writes + 1);
});

test('start, the check after the bump, and onForeground survive one failed read each', async () => {
    const h = createHarness({ files: { [LEASE]: leaseFile({ holder: 'page-a', epoch: 3 }) } });
    h.server.dropLeaseReads = 1;
    h.server.afterUpload = () => { h.server.dropLeaseReads = 1; };
    assert.strictEqual((await h.lease.start()).status, 'holder');
    assert.strictEqual(retryLogs(h).length, 2, 'the first read and the check after the bump');
    h.server.dropLeaseReads = 1;
    assert.strictEqual((await h.lease.onForeground()).status, 'holder');
    assert.strictEqual(retryLogs(h).length, 3);
});

test('Use here: the check after the claim retries instead of parking (Refresh and Use here recover)', async () => {
    const h = createHarness({ files: { [LEASE]: leaseFile({ holder: 'page-b', epoch: 3 }) } });
    await h.lease.start();
    h.server.afterUpload = () => { h.server.dropLeaseReads = 2; };
    assert.deepStrictEqual(await h.lease.useHere(), { status: 'reload', pair: { holder: h.lease.pageId(), epoch: 4 } });
});

test('resume after a freeze: a failed read retries and the page holds again', async () => {
    const h = await holderHarness();
    await h.lease.release('freeze');
    h.server.dropLeaseReads = 1;
    assert.strictEqual((await h.lease.resumeAfterFreeze()).status, 'holder');
});

test('left for good while a check retries: the request stays held, nothing claims', async () => {
    const h = await holderHarness();
    const open = gateRetryDelay(h);
    h.server.dropLeaseReads = 1;
    const verdict = track(h.lease.gate(...SAVE));
    await flush(5);
    await h.lease.release('pagehide');
    open();
    await flush(5);
    assert.strictEqual(verdict.result().value, 'hold');
    assert.strictEqual(h.lease.status().phase, 'parked');
});
