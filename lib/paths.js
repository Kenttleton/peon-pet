'use strict';

const os = require('os');
const path = require('path');

const APP_NAME = 'Peon Pet';

function getUserDataDir() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_NAME);
  }
  return path.join(os.homedir(), '.config', APP_NAME);
}

function getConfigPath() {
  return path.join(getUserDataDir(), 'peon-pet-config.json');
}

// Where main.js (Task 5) writes `{ "port": <number> }` once it starts the
// hook listener, and where bin/peon-pet-claude-hook.js reads it from to
// learn which port to POST to. The file may legitimately not exist yet
// (peon-pet isn't running, or hasn't started the listener) — callers must
// treat that defensively.
function getHookPortFilePath() {
  return path.join(getUserDataDir(), 'activity-hook-port.json');
}

function getBundledPacksDir() {
  return path.join(__dirname, '..', 'renderer', 'assets');
}

function getCustomPacksDir() {
  return path.join(os.homedir(), '.openpeon', 'pets');
}

function getBundledSubagentLayoutsDir() {
  return path.join(__dirname, '..', 'renderer', 'subagent-layouts');
}

function getCustomSubagentLayoutsDir() {
  return path.join(os.homedir(), '.openpeon', 'subagent-layouts');
}

module.exports = {
  getUserDataDir,
  getConfigPath,
  getHookPortFilePath,
  getBundledPacksDir,
  getCustomPacksDir,
  getBundledSubagentLayoutsDir,
  getCustomSubagentLayoutsDir,
};
