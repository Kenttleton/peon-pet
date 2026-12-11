'use strict';

const fs = require('fs');
const path = require('path');

// Native Claude Code `hook_event_name` values peon-pet needs a
// settings.json entry for — mirrors lib/claude-code-adapter.js's
// HOOK_EVENT_MAP left column (Task 3's native-hook mapping table).
// Deliberately duplicated rather than imported: this installer has no
// dependency on the adapter module, so the two lists are independent and
// must be kept in sync by hand if either one changes.
const NATIVE_HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'Stop',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'SubagentStart',
  'SubagentStop',
  'Notification',
  'PermissionRequest',
  'PreCompact',
];

// The command peon-pet installs for itself by default, and the one
// uninstallHooks looks for when the caller doesn't supply its own (e.g.
// `peon-pet hooks uninstall` — there's only ever one real peon-pet
// command). Quoted so a path containing spaces (e.g. under "Application
// Support") still works as a shell command.
const HOOK_SCRIPT_PATH = path.join(__dirname, '..', 'bin', 'peon-pet-claude-hook.js');
const DEFAULT_HOOK_COMMAND = `node "${HOOK_SCRIPT_PATH}"`;

// A missing or unparseable settings.json is treated as `{}` — same
// convention as lib/config-manager.js's own `_load()`. We can't recover
// malformed JSON, and refusing to install isn't signaled anywhere in the
// design, so this mirrors the codebase's established fallback.
function readSettings(settingsPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeSettings(settingsPath, settings) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
}

function entryHasCommand(entry, command) {
  return !!entry && Array.isArray(entry.hooks) && entry.hooks.some((h) => h && h.command === command);
}

/**
 * Adds a peon-pet hook entry — `{ matcher: '', hooks: [{ type: 'command',
 * command: hookCommand }] }` — to every native event in
 * NATIVE_HOOK_EVENTS, without disturbing any existing entry: any other
 * tool's, or peon-pet's own from a previous install (this is idempotent —
 * an event array already containing an entry with this exact `command` is
 * left alone).
 */
function installHooks(settingsPath, { hookCommand = DEFAULT_HOOK_COMMAND } = {}) {
  const settings = readSettings(settingsPath);
  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) {
    settings.hooks = {};
  }

  for (const eventName of NATIVE_HOOK_EVENTS) {
    const existing = Array.isArray(settings.hooks[eventName]) ? settings.hooks[eventName] : [];
    const alreadyPresent = existing.some((entry) => entryHasCommand(entry, hookCommand));
    settings.hooks[eventName] = alreadyPresent
      ? existing
      : [...existing, { matcher: '', hooks: [{ type: 'command', command: hookCommand }] }];
  }

  writeSettings(settingsPath, settings);
  return settings;
}

/**
 * Removes only the entries installHooks added (matched by exact
 * `command`), leaving every other entry — any other tool's — untouched.
 * A settings file that doesn't exist, or has no matching entries, is a
 * no-op: nothing is created or rewritten.
 */
function uninstallHooks(settingsPath, { hookCommand = DEFAULT_HOOK_COMMAND } = {}) {
  if (!fs.existsSync(settingsPath)) return {};

  const settings = readSettings(settingsPath);
  if (settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)) {
    for (const eventName of Object.keys(settings.hooks)) {
      const arr = settings.hooks[eventName];
      if (!Array.isArray(arr)) continue;
      settings.hooks[eventName] = arr.filter((entry) => !entryHasCommand(entry, hookCommand));
    }
  }

  writeSettings(settingsPath, settings);
  return settings;
}

module.exports = {
  installHooks,
  uninstallHooks,
  NATIVE_HOOK_EVENTS,
  DEFAULT_HOOK_COMMAND,
};
