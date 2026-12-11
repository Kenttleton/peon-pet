const http = require('http');
const { createHookListener } = require('../lib/hook-listener');

function postJson(port, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/event', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      (res) => { let chunks = ''; res.on('data', c => chunks += c); res.on('end', () => resolve({ status: res.statusCode, body: chunks })); });
    req.on('error', reject);
    req.write(data);
    req.end();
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
});
