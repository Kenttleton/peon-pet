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

  describe('startupMaxAgeMs', () => {
    function backdate(fp, msAgo) {
      const t = new Date(Date.now() - msAgo);
      fs.utimesSync(fp, t, t);
    }

    test('a file older than startupMaxAgeMs at startup is not replayed, but content appended later is delivered as new (no replay)', async () => {
      const dir = tmpDir();
      const fp = path.join(dir, 'old.log');
      fs.writeFileSync(fp, 'ancient history\n');
      backdate(fp, 60 * 60 * 1000); // 1h old
      const calls = [];
      const idled = [];
      const watcher = createFsActivityWatcher();
      watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 300, startupMaxAgeMs: 10 * 60 * 1000, onNewContent: (f, t, meta) => calls.push({ t, meta }), onIdle: (f) => idled.push(f) });
      await watcher.start();
      expect(calls).toEqual([]);

      await new Promise(r => setTimeout(r, 500)); // past idleTimeoutMs: nothing delivered, so nothing to go idle
      expect(idled).toEqual([]);

      fs.appendFileSync(fp, 'fresh\n');
      await new Promise(r => setTimeout(r, 700)); // allow a poll cycle
      expect(calls.map(c => c.t)).toEqual(['fresh\n']);
      expect(calls[0].meta.isStartup).toBe(false);
      await watcher.stop();
    }, 10000);

    test('a file younger than startupMaxAgeMs at startup is delivered as usual, with its mtimeMs', async () => {
      const dir = tmpDir();
      const fp = path.join(dir, 'recent.log');
      fs.writeFileSync(fp, 'recent\n');
      backdate(fp, 60 * 1000); // 1 min old
      const expectedMtime = fs.statSync(fp).mtimeMs;
      const calls = [];
      const watcher = createFsActivityWatcher();
      watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 1000, startupMaxAgeMs: 10 * 60 * 1000, onNewContent: (f, t, meta) => calls.push({ t, meta }), onIdle: () => {} });
      await watcher.start();
      expect(calls).toHaveLength(1);
      expect(calls[0].t).toBe('recent\n');
      expect(calls[0].meta).toEqual({ isStartup: true, mtimeMs: expectedMtime });
      await watcher.stop();
    });

    test('the age filter applies only to the startup scan, never to a file discovered live', async () => {
      const dir = tmpDir();
      const calls = [];
      const watcher = createFsActivityWatcher();
      watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 1000, startupMaxAgeMs: 10 * 60 * 1000, onNewContent: (f, t) => calls.push(t), onIdle: () => {} });
      await watcher.start();
      const fp = path.join(dir, 'late.log');
      fs.writeFileSync(fp, 'copied in\n');
      backdate(fp, 60 * 60 * 1000);
      await new Promise(r => setTimeout(r, 1300)); // allow the next periodic root scan
      expect(calls).toEqual(['copied in\n']);
      await watcher.stop();
    }, 10000);
  });

  test('a finished file goes idle exactly once: re-registration with no new content does not re-arm the idle timer', async () => {
    const dir = tmpDir();
    const fp = path.join(dir, 'done.log');
    fs.writeFileSync(fp, 'last words\n');
    const idled = [];
    const calls = [];
    const watcher = createFsActivityWatcher();
    watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 200, onNewContent: (f, t) => calls.push(t), onIdle: (f) => idled.push(f) });
    await watcher.start();
    // Under the old behavior each idle -> teardown -> re-register (next 1s
    // scan) -> fresh idle timer cycle took ~1.2s, so this window would have
    // seen ~3 onIdle calls.
    await new Promise(r => setTimeout(r, 4000));
    expect(idled).toEqual([fp]);
    expect(calls).toEqual(['last words\n']);

    // And the file is still genuinely tracked: new content is delivered and
    // re-arms the idle clock exactly once more.
    fs.appendFileSync(fp, 'encore\n');
    await new Promise(r => setTimeout(r, 1000));
    expect(calls).toEqual(['last words\n', 'encore\n']);
    expect(idled).toEqual([fp, fp]);
    await watcher.stop();
  }, 10000);
});
