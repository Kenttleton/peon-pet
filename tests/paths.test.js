'use strict';

const os = require('os');
const path = require('path');
const { getUserDataDir, getConfigPath, getHookPortFilePath, getBundledPacksDir, getCustomPacksDir, getBundledSubagentLayoutsDir, getCustomSubagentLayoutsDir } = require('../lib/paths');

describe('paths', () => {
  test('getUserDataDir returns macOS convention on darwin', () => {
    const dir = getUserDataDir();
    expect(dir).toBe(path.join(os.homedir(), 'Library', 'Application Support', 'Peon Pet'));
  });

  test('getConfigPath is inside getUserDataDir', () => {
    expect(getConfigPath()).toBe(path.join(getUserDataDir(), 'peon-pet-config.json'));
  });

  test('getHookPortFilePath is inside getUserDataDir', () => {
    expect(getHookPortFilePath()).toBe(path.join(getUserDataDir(), 'activity-hook-port.json'));
  });

  test('getBundledPacksDir points at renderer/assets', () => {
    expect(getBundledPacksDir()).toBe(path.join(__dirname, '..', 'renderer', 'assets'));
  });

  test('getCustomPacksDir points at ~/.openpeon/pets', () => {
    expect(getCustomPacksDir()).toBe(path.join(os.homedir(), '.openpeon', 'pets'));
  });

  test('getBundledSubagentLayoutsDir points at renderer/subagent-layouts', () => {
    expect(getBundledSubagentLayoutsDir()).toBe(path.join(__dirname, '..', 'renderer', 'subagent-layouts'));
  });

  test('getCustomSubagentLayoutsDir points at ~/.openpeon/subagent-layouts', () => {
    expect(getCustomSubagentLayoutsDir()).toBe(path.join(os.homedir(), '.openpeon', 'subagent-layouts'));
  });
});
