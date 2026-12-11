'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { installHooks, uninstallHooks, NATIVE_HOOK_EVENTS } = require('../lib/hook-installer');
const { HOOK_EVENT_MAP } = require('../lib/claude-code-adapter');

const HOOK_COMMAND = 'node "/fake/path/to/bin/peon-pet-claude-hook.js"';
const OTHER_HOOK_COMMAND = 'node "/fake/path/to/some-other-tool/hook.js"';

function mkdtemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'peon-pet-hook-installer-'));
}

function readJSON(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

describe('hook-installer', () => {
  let dir;
  let settingsPath;

  beforeEach(() => {
    dir = mkdtemp();
    settingsPath = path.join(dir, 'settings.json');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  describe('installHooks', () => {
    test('adds entries to a file with no hooks key at all', () => {
      fs.writeFileSync(settingsPath, JSON.stringify({ someOtherTopLevelSetting: true }));

      installHooks(settingsPath, { hookCommand: HOOK_COMMAND });

      const settings = readJSON(settingsPath);
      expect(settings.someOtherTopLevelSetting).toBe(true);
      expect(settings.hooks).toBeDefined();
      for (const eventName of NATIVE_HOOK_EVENTS) {
        expect(settings.hooks[eventName]).toEqual([
          { matcher: '', hooks: [{ type: 'command', command: HOOK_COMMAND }] },
        ]);
      }
    });

    test('works when the settings file does not exist yet', () => {
      installHooks(settingsPath, { hookCommand: HOOK_COMMAND });

      const settings = readJSON(settingsPath);
      expect(settings.hooks.SessionStart).toEqual([
        { matcher: '', hooks: [{ type: 'command', command: HOOK_COMMAND }] },
      ]);
    });

    test("appends to an existing event array without disturbing another tool's entry", () => {
      const peonPingEntry = { matcher: '', hooks: [{ type: 'command', command: OTHER_HOOK_COMMAND }] };
      fs.writeFileSync(settingsPath, JSON.stringify({
        hooks: { SessionStart: [peonPingEntry] },
      }));

      installHooks(settingsPath, { hookCommand: HOOK_COMMAND });

      const settings = readJSON(settingsPath);
      expect(settings.hooks.SessionStart).toEqual([
        peonPingEntry,
        { matcher: '', hooks: [{ type: 'command', command: HOOK_COMMAND }] },
      ]);
    });

    test('is idempotent: calling it twice produces exactly one peon-pet entry per event', () => {
      installHooks(settingsPath, { hookCommand: HOOK_COMMAND });
      installHooks(settingsPath, { hookCommand: HOOK_COMMAND });

      const settings = readJSON(settingsPath);
      for (const eventName of NATIVE_HOOK_EVENTS) {
        const matching = settings.hooks[eventName].filter(
          (entry) => entry.hooks.some((h) => h.command === HOOK_COMMAND)
        );
        expect(matching).toHaveLength(1);
      }
    });

    test('a settings.json with invalid JSON throws and is left completely untouched', () => {
      const corrupt = '{ "permissions": { "allow": ["Bash"] }, oops not valid json';
      fs.writeFileSync(settingsPath, corrupt);

      expect(() => installHooks(settingsPath, { hookCommand: HOOK_COMMAND })).toThrow(/not valid JSON/);

      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(corrupt);
      expect(fs.readdirSync(dir)).toEqual(['settings.json']); // no stray temp file either
    });

    test('a settings.json whose top level is not an object throws and is left untouched', () => {
      fs.writeFileSync(settingsPath, '["not", "an", "object"]');
      expect(() => installHooks(settingsPath, { hookCommand: HOOK_COMMAND })).toThrow();
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe('["not", "an", "object"]');
    });

    test('an empty settings.json is treated as {}', () => {
      fs.writeFileSync(settingsPath, '  \n');
      installHooks(settingsPath, { hookCommand: HOOK_COMMAND });
      expect(readJSON(settingsPath).hooks.Stop).toHaveLength(1);
    });

    test('writes atomically: no temp file is left behind, and a symlinked settings.json is updated through the link', () => {
      const realPath = path.join(dir, 'real-settings.json');
      fs.writeFileSync(realPath, JSON.stringify({ keep: 1 }));
      fs.symlinkSync(realPath, settingsPath);

      installHooks(settingsPath, { hookCommand: HOOK_COMMAND });

      expect(fs.lstatSync(settingsPath).isSymbolicLink()).toBe(true);
      expect(readJSON(realPath).keep).toBe(1);
      expect(readJSON(realPath).hooks.Stop).toHaveLength(1);
      expect(fs.readdirSync(dir).sort()).toEqual(['real-settings.json', 'settings.json']);
    });
  });

  test("NATIVE_HOOK_EVENTS is exactly the adapter's HOOK_EVENT_MAP keys (no drift)", () => {
    expect([...NATIVE_HOOK_EVENTS].sort()).toEqual(Object.keys(HOOK_EVENT_MAP).sort());
  });

  describe('uninstallHooks', () => {
    test("removes only peon-pet's entries, leaving other tools' entries intact", () => {
      const peonPingEntry = { matcher: '', hooks: [{ type: 'command', command: OTHER_HOOK_COMMAND }] };
      fs.writeFileSync(settingsPath, JSON.stringify({
        hooks: { SessionStart: [peonPingEntry] },
      }));
      installHooks(settingsPath, { hookCommand: HOOK_COMMAND });

      uninstallHooks(settingsPath, { hookCommand: HOOK_COMMAND });

      const settings = readJSON(settingsPath);
      expect(settings.hooks.SessionStart).toEqual([peonPingEntry]);
      for (const eventName of NATIVE_HOOK_EVENTS) {
        const matching = settings.hooks[eventName].filter(
          (entry) => entry.hooks.some((h) => h.command === HOOK_COMMAND)
        );
        expect(matching).toHaveLength(0);
      }
    });

    test('on a file with no peon-pet hooks is a no-op', () => {
      const peonPingEntry = { matcher: '', hooks: [{ type: 'command', command: OTHER_HOOK_COMMAND }] };
      const before = {
        someOtherTopLevelSetting: true,
        hooks: { SessionStart: [peonPingEntry], Stop: [] },
      };
      fs.writeFileSync(settingsPath, JSON.stringify(before));

      uninstallHooks(settingsPath, { hookCommand: HOOK_COMMAND });

      expect(readJSON(settingsPath)).toEqual(before);
    });

    test('on a settings.json with invalid JSON throws and leaves it untouched', () => {
      fs.writeFileSync(settingsPath, '{ broken');
      expect(() => uninstallHooks(settingsPath, { hookCommand: HOOK_COMMAND })).toThrow(/not valid JSON/);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe('{ broken');
    });

    test('on a nonexistent settings file is a no-op and does not create one', () => {
      uninstallHooks(settingsPath, { hookCommand: HOOK_COMMAND });

      expect(fs.existsSync(settingsPath)).toBe(false);
    });
  });
});
