'use strict';

const fs = require('fs');
const path = require('path');

const { HOOK_EVENT_MAP } = require('./claude-code-adapter');

// Native Claude Code `hook_event_name` values peon-pet needs a
// settings.json entry for — derived directly from the adapter's own
// mapping table, so installing a hook for an event the adapter doesn't
// understand (or forgetting one it does) can't happen by drift.
const NATIVE_HOOK_EVENTS = Object.keys(HOOK_EVENT_MAP);

// The command peon-pet installs for itself by default, and the one
// uninstallHooks looks for when the caller doesn't supply its own (e.g.
// `peon-pet hooks uninstall` — there's only ever one real peon-pet
// command). Quoted so a path containing spaces (e.g. under "Application
// Support") still works as a shell command.
const HOOK_SCRIPT_PATH = path.join(__dirname, '..', 'bin', 'peon-pet-claude-hook.js');
const DEFAULT_HOOK_COMMAND = `node "${HOOK_SCRIPT_PATH}"`;

// A missing or empty settings.json is treated as `{}`. One that exists but
// doesn't parse as a JSON object THROWS instead: this file belongs to
// Claude Code and every other tool that hooks into it, and writing our
// entries over a `{}` fallback would silently destroy all of theirs (a
// single typo, or another tool's partial write caught mid-flight, would be
// enough). The caller surfaces the error; nothing is written.
function readSettings(settingsPath) {
  let raw;
  try {
    raw = fs.readFileSync(settingsPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  if (!raw.trim()) return {};

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${settingsPath} is not valid JSON (${err.message}); refusing to modify it. Fix the file and try again.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${settingsPath} does not contain a JSON object; refusing to modify it.`);
  }
  return parsed;
}

// Writes via a temp file in the same directory + rename, so a crash or
// kill mid-write can never leave a truncated settings.json behind — the
// file is either the old version or the new one. Writes through a symlink
// (e.g. a dotfiles-managed settings.json) to its real target rather than
// replacing the link, and keeps the existing file's permission bits.
function writeSettings(settingsPath, settings) {
  let target = settingsPath;
  try { target = fs.realpathSync(settingsPath); } catch {}
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });

  let mode;
  try { mode = fs.statSync(target).mode & 0o777; } catch {}

  const tmpPath = path.join(dir, `.${path.basename(target)}.peon-pet-${process.pid}-${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2) + '\n', { encoding: 'utf8', mode });
    fs.renameSync(tmpPath, target);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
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
