const http = require('http');
const { createHookListener } = require('../lib/hook-listener');

// Every request uses `agent: false` — a fresh connection per request — so a
// request can never be sent on a pooled keep-alive socket the server has
// just torn down (e.g. after rejecting an oversized body), which used to
// surface intermittently as a client-side `write EPIPE`.
function postJson(port, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/event', method: 'POST', agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      (res) => { let chunks = ''; res.on('data', c => chunks += c); res.on('end', () => resolve({ status: res.statusCode, body: chunks })); });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

// Posts a raw, pre-serialized body (used to exceed the size cap with a
// payload too large to build via postJson's JSON.stringify ergonomically).
// The server may destroy the connection mid-upload once it detects the body
// is oversized, so a reset (sync throw from write()/end(), or an async
// 'error' event) is an acceptable outcome here, not a test failure.
function postRaw(port, rawBody) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/event', method: 'POST', agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(rawBody) } },
      (res) => { let chunks = ''; res.on('data', c => chunks += c); res.on('end', () => resolve({ status: res.statusCode, body: chunks })); });
    req.on('error', () => resolve({ status: null, body: '' }));
    try {
      req.write(rawBody);
      req.end();
    } catch {
      resolve({ status: null, body: '' });
    }
  });
}

describe('createHookListener', () => {
  test('dispatches to the handler registered for the matching agent tag only', async () => {
    const seenByA = [], seenByB = [];
    const listener = createHookListener();
    listener.registerAgent('agent-a', (p) => seenByA.push(p));
    listener.registerAgent('agent-b', (p) => seenByB.push(p));
    await listener.start();
    await postJson(listener.port, { agent: 'agent-a', payload: { hello: 'world' } });
    expect(seenByA).toEqual([{ hello: 'world' }]);
    expect(seenByB).toEqual([]);
    await listener.stop();
  });

  test('responds 404 for a tag with no registered handler', async () => {
    const listener = createHookListener();
    await listener.start();
    const res = await postJson(listener.port, { agent: 'nobody-registered', payload: {} });
    expect(res.status).toBe(404);
    await listener.stop();
  });

  test('responds 400 for a malformed envelope', async () => {
    const listener = createHookListener();
    await listener.start();
    const res = await postJson(listener.port, { not: 'the right shape' });
    expect(res.status).toBe(400);
    await listener.stop();
  });

  test('exposes the OS-assigned port after start()', async () => {
    const listener = createHookListener();
    await listener.start();
    expect(typeof listener.port).toBe('number');
    expect(listener.port).toBeGreaterThan(0);
    await listener.stop();
  });

  test('a handler that throws does not crash the listener, which stays responsive for other agents', async () => {
    const listener = createHookListener();
    listener.registerAgent('agent-throws', () => { throw new Error('boom'); });
    const seenByOk = [];
    listener.registerAgent('agent-ok', (p) => seenByOk.push(p));
    await listener.start();

    const res1 = await postJson(listener.port, { agent: 'agent-throws', payload: { x: 1 } });
    expect(res1.status).toBeGreaterThanOrEqual(400); // the server must still answer, not hang or crash

    const res2 = await postJson(listener.port, { agent: 'agent-ok', payload: { hello: 'still alive' } });
    expect(res2.status).toBe(200);
    expect(seenByOk).toEqual([{ hello: 'still alive' }]);
    await listener.stop();
  });

  test('rejects a request body exceeding the size cap, and the server remains usable afterward', async () => {
    const listener = createHookListener();
    listener.registerAgent('agent-a', () => {});
    await listener.start();

    const hugeBody = JSON.stringify({ agent: 'agent-a', payload: { blob: 'x'.repeat(1024 * 1024) } }); // 1MB, well over any reasonable hook-payload cap
    const res1 = await postRaw(listener.port, hugeBody);
    // Either an explicit rejection status, or the connection was reset while oversending (status null) — both mean
    // the oversized body was never buffered to completion and parsed.
    if (res1.status !== null) expect([400, 413]).toContain(res1.status);

    const res2 = await postJson(listener.port, { agent: 'agent-a', payload: {} });
    expect(res2.status).toBe(200);
    await listener.stop();
  });
});
