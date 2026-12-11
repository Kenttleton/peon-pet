'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { installHooks, uninstallHooks, NATIVE_HOOK_EVENTS } = require('../lib/hook-installer');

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

    test('a settings.json with invalid JSON is treated as empty and does not throw', () => {
      fs.writeFileSync(settingsPath, '{ not valid json');

      expect(() => installHooks(settingsPath, { hookCommand: HOOK_COMMAND })).not.toThrow();

      const settings = readJSON(settingsPath);
      expect(settings.hooks.Stop).toEqual([
        { matcher: '', hooks: [{ type: 'command', command: HOOK_COMMAND }] },
      ]);
    });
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

    test('on a nonexistent settings file is a no-op and does not create one', () => {
      uninstallHooks(settingsPath, { hookCommand: HOOK_COMMAND });

      expect(fs.existsSync(settingsPath)).toBe(false);
    });
  });
});
