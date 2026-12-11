const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFsActivityWatcher } = require('../lib/fs-activity-watcher');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'peon-pet-fsw-test-')); }

describe('createFsActivityWatcher', () => {
  test('startup scan calls onNewContent with isStartup:true for a pre-existing file', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'a.log'), 'hello\n');
    const calls = [];
    const watcher = createFsActivityWatcher();
    watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 1000, onNewContent: (fp, text, meta) => calls.push({ fp, text, meta }), onIdle: () => {} });
    await watcher.start();
    expect(calls.length).toBe(1);
    expect(calls[0].meta.isStartup).toBe(true);
    expect(calls[0].text).toBe('hello\n');
    await watcher.stop();
  });

  test('a live file append calls onNewContent with isStartup:false', async () => {
    const dir = tmpDir();
    const fp = path.join(dir, 'b.log');
    fs.writeFileSync(fp, '');
    const watcher = createFsActivityWatcher();
    const calls = [];
    watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 1000, onNewContent: (f, text, meta) => calls.push({ f, text, meta }), onIdle: () => {} });
    await watcher.start();
    fs.appendFileSync(fp, 'new line\n');
    await new Promise(r => setTimeout(r, 600)); // allow a poll cycle
    expect(calls.some(c => c.text === 'new line\n' && c.meta.isStartup === false)).toBe(true);
    await watcher.stop();
  });

  test('onIdle fires after idleTimeoutMs of no new content on a watched file', async () => {
    const dir = tmpDir();
    const fp = path.join(dir, 'c.log');
    fs.writeFileSync(fp, 'x\n');
    const idled = [];
    const watcher = createFsActivityWatcher();
    watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 300, onNewContent: () => {}, onIdle: (f) => idled.push(f) });
    await watcher.start();
    await new Promise(r => setTimeout(r, 500));
    expect(idled).toEqual([fp]);
    await watcher.stop();
  });

  test('two separate watch() registrations never cross-deliver events', async () => {
    const dirA = tmpDir(), dirB = tmpDir();
    fs.writeFileSync(path.join(dirA, 'a.log'), 'A\n');
    fs.writeFileSync(path.join(dirB, 'b.log'), 'B\n');
    const seenA = [], seenB = [];
    const watcher = createFsActivityWatcher();
    watcher.watch({ root: dirA, glob: '*.log', idleTimeoutMs: 1000, onNewContent: (f, t) => seenA.push(t), onIdle: () => {} });
    watcher.watch({ root: dirB, glob: '*.log', idleTimeoutMs: 1000, onNewContent: (f, t) => seenB.push(t), onIdle: () => {} });
    await watcher.start();
    expect(seenA).toEqual(['A\n']);
    expect(seenB).toEqual(['B\n']);
    await watcher.stop();
  });
});
