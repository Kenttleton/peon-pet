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

  test('unwatch() followed by a fresh watch() on the same root resumes from where it left off, with no replay', async () => {
    const dir = tmpDir();
    const fp = path.join(dir, 'e.log');
    fs.writeFileSync(fp, 'one\n');
    const watcher = createFsActivityWatcher();
    const calls1 = [];
    watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 1000, onNewContent: (f, t) => calls1.push(t), onIdle: () => {} });
    await watcher.start();
    expect(calls1).toEqual(['one\n']);

    watcher.unwatch(dir);

    const calls2 = [];
    watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 1000, onNewContent: (f, t) => calls2.push(t), onIdle: () => {} });
    fs.appendFileSync(fp, 'two\n');
    await new Promise(r => setTimeout(r, 1300)); // allow the next periodic root scan to re-register and read
    expect(calls2).toEqual(['two\n']); // only the delta since teardown, never a replay of 'one\n'
    await watcher.stop();
  }, 10000);

  test('a file re-enters watching after onIdle fires and delivers only the bytes written after revival', async () => {
    const dir = tmpDir();
    const fp = path.join(dir, 'd.log');
    fs.writeFileSync(fp, 'first\n');
    const watcher = createFsActivityWatcher();
    const newContentCalls = [];
    const idled = [];
    watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 200, onNewContent: (f, t) => newContentCalls.push(t), onIdle: (f) => idled.push(f) });
    await watcher.start();
    await new Promise(r => setTimeout(r, 400)); // allow onIdle to fire
    expect(idled).toEqual([fp]);
    expect(newContentCalls).toEqual(['first\n']); // delivered once, during startup

    fs.appendFileSync(fp, 'revived\n');
    await new Promise(r => setTimeout(r, 1300)); // allow the next periodic root scan to re-register the file
    expect(newContentCalls).toEqual(['first\n', 'revived\n']); // only the new delta, no replay of 'first\n'
    await watcher.stop();
  }, 10000);

  test('a remembered offset is pruned once the file is gone, so a later file at the same path starts fresh', async () => {
    const dir = tmpDir();
    const fp = path.join(dir, 'f.log');
    fs.writeFileSync(fp, 'AAAAAA\n'); // 7 bytes; this is the offset that would be remembered on idle
    const watcher = createFsActivityWatcher();
    const newContentCalls = [];
    const idled = [];
    watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 200, onNewContent: (f, t) => newContentCalls.push(t), onIdle: (f) => idled.push(f) });
    await watcher.start();
    await new Promise(r => setTimeout(r, 400)); // allow onIdle to fire, remembering offset 7
    expect(idled).toEqual([fp]);

    fs.unlinkSync(fp); // the path no longer matches any scan, so its remembered offset should be pruned
    await new Promise(r => setTimeout(r, 800)); // allow a periodic root scan to run while the path is absent

    // Recreate at the same path with content longer than the stale offset (7 bytes), so if pruning
    // had NOT happened, the stale offset would make the next read skip the leading bytes instead of
    // delivering the whole (brand-new, as far as this path is concerned) file.
    fs.writeFileSync(fp, 'BBBBBBBBBB\n'); // 11 bytes
    await new Promise(r => setTimeout(r, 1100)); // allow the next periodic root scan to re-register it
    expect(newContentCalls).toEqual(['AAAAAA\n', 'BBBBBBBBBB\n']);
    await watcher.stop();
  }, 10000);
});
