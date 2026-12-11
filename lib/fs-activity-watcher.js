'use strict';

const fs = require('fs');
const path = require('path');

const SCAN_INTERVAL_MS = 1000;
const FILE_POLL_INTERVAL_MS = 500;

/**
 * Generic, content-blind filesystem activity watcher.
 *
 * Watches one or more root directories for files matching a glob, reports
 * newly-appended raw text to a caller-supplied callback, and reports when a
 * given file has gone quiet for a caller-supplied timeout. It has no idea
 * what the files contain or who writes them — that interpretation belongs
 * entirely to the caller (an adapter).
 */
function createFsActivityWatcher() {
  // { root, glob, idleTimeoutMs, onNewContent, onIdle, startupMaxAgeMs? }
  // onNewContent(filePath, text, { isStartup, mtimeMs }) — mtimeMs is the
  // file's modification time as of the read that produced `text`.
  // startupMaxAgeMs (optional): during the startup scan only, a file whose
  // mtime is older than this is seeded to end-of-file instead of having its
  // existing content delivered (see initialOffsetFor).
  const registrations = [];
  const fileStates = new Map(); // filePath -> state, only while actively watched
  const knownFiles = new Set();
  // filePath -> last-read byte offset. Outlives teardown (unwatch()/idle),
  // so re-discovering a path later resumes from where it left off instead
  // of redelivering already-reported bytes.
  const lastOffsets = new Map();
  let scanInterval = null;
  let startupScanDone = false;

  function watch(registration) {
    registrations.push(registration);
  }

  function unwatch(root) {
    for (const [filePath, state] of fileStates) {
      if (state.registration.root === root) {
        lastOffsets.set(filePath, state.offset);
        teardownFile(state);
        fileStates.delete(filePath);
        knownFiles.delete(filePath);
      }
    }
    for (let i = registrations.length - 1; i >= 0; i--) {
      if (registrations[i].root === root) registrations.splice(i, 1);
    }
  }

  async function start() {
    scan();
    startupScanDone = true;
    scanInterval = setInterval(scan, SCAN_INTERVAL_MS);
  }

  async function stop() {
    if (scanInterval) clearInterval(scanInterval);
    scanInterval = null;
    for (const state of fileStates.values()) teardownFile(state);
    fileStates.clear();
    knownFiles.clear();
    startupScanDone = false;
  }

  function scan() {
    const matchedPaths = new Set();
    for (const registration of registrations) {
      scanRegistration(registration, matchedPaths);
    }
    pruneLastOffsets(matchedPaths);
  }

  function scanRegistration(registration, matchedPaths) {
    const { root, glob } = registration;
    if (!fs.existsSync(root)) return;

    if (!registration._matcher) registration._matcher = globToRegExp(glob);

    const found = [];
    walkDir(root, root, found);

    for (const { relPath, fullPath } of found) {
      if (registration._matcher.test(relPath)) {
        matchedPaths.add(fullPath);
        registerFile(fullPath, registration);
      }
    }
  }

  // lastOffsets only needs to remember a path that still exists and still
  // matches some registration's glob — that's the only case where a future
  // re-registration of that same path should resume rather than start over.
  // Anything else (deleted, moved, rotated out of the glob, or its root's
  // registration gone) is forgotten, bounding the map's size to currently
  // relevant paths instead of growing for the life of the process.
  function pruneLastOffsets(matchedPaths) {
    for (const filePath of lastOffsets.keys()) {
      if (!matchedPaths.has(filePath)) lastOffsets.delete(filePath);
    }
  }

  function registerFile(filePath, registration) {
    if (knownFiles.has(filePath)) return;
    knownFiles.add(filePath);
    watchFile(filePath, registration);
  }

  function watchFile(filePath, registration) {
    const isStartup = !startupScanDone;

    const state = {
      filePath,
      registration,
      offset: initialOffsetFor(filePath, registration, isStartup),
      mtimeMs: null,
      fsWatcher: null,
      pollInterval: null,
      idleTimer: null,
    };

    const resetIdleTimer = () => {
      if (state.idleTimer) clearTimeout(state.idleTimer);
      state.idleTimer = setTimeout(() => {
        lastOffsets.set(filePath, state.offset);
        registration.onIdle(filePath);
        teardownFile(state);
        fileStates.delete(filePath);
        knownFiles.delete(filePath);
      }, registration.idleTimeoutMs);
    };

    // The idle clock only ever (re)starts right after content was actually
    // delivered. A read that finds nothing new — including the initial read
    // of a re-registration after an idle teardown, or of a file seeded to
    // EOF by the startup age filter — must NOT arm it: otherwise a finished
    // file would go idle -> teardown -> re-register -> idle again forever,
    // re-firing onIdle every idleTimeoutMs + scan interval.
    const deliver = (text, isStartupRead) => {
      registration.onNewContent(filePath, text, { isStartup: isStartupRead, mtimeMs: state.mtimeMs });
      resetIdleTimer();
    };

    // Used for every read after the initial one: fs.watch events and poll ticks.
    const readNew = () => {
      const text = readNewText(state);
      if (text !== null) deliver(text, false);
    };

    try { state.fsWatcher = fs.watch(filePath, readNew); } catch {}
    state.pollInterval = setInterval(readNew, FILE_POLL_INTERVAL_MS);
    fileStates.set(filePath, state);

    // Initial read carries the real isStartup value; later reads never do.
    const initialText = readNewText(state);
    if (initialText !== null) deliver(initialText, isStartup);
  }

  // A path never seen before starts at offset 0 — unless this is the
  // startup scan and the registration set `startupMaxAgeMs` and the file's
  // mtime is older than that, in which case it starts at end-of-file: its
  // existing content is history, not activity, so it's tracked (anything
  // appended later is delivered normally) but never replayed. A path seen
  // before (and torn down via unwatch() or idle) resumes from its
  // remembered offset, unless the file is now smaller than that offset
  // (truncated or replaced), in which case it's treated as a new file and
  // starts over at 0.
  function initialOffsetFor(filePath, registration, isStartup) {
    const remembered = lastOffsets.get(filePath);
    let stat;
    try { stat = fs.statSync(filePath); } catch { return 0; }
    if (remembered !== undefined) return stat.size < remembered ? 0 : remembered;

    const maxAge = registration.startupMaxAgeMs;
    if (isStartup && typeof maxAge === 'number' && Date.now() - stat.mtimeMs > maxAge) {
      return stat.size;
    }
    return 0;
  }

  function teardownFile(state) {
    try { state.fsWatcher && state.fsWatcher.close(); } catch {}
    if (state.pollInterval) clearInterval(state.pollInterval);
    if (state.idleTimer) clearTimeout(state.idleTimer);
  }

  // Returns the newly-available text since the last read, or null if there is none.
  function readNewText(state) {
    let buf;
    try {
      const fd = fs.openSync(state.filePath, 'r');
      const stat = fs.fstatSync(fd);
      const size = stat.size;
      if (size <= state.offset) { fs.closeSync(fd); return null; }
      state.mtimeMs = stat.mtimeMs;
      buf = Buffer.alloc(size - state.offset);
      fs.readSync(fd, buf, 0, buf.length, state.offset);
      state.offset = size;
      fs.closeSync(fd);
    } catch { return null; }
    return buf.toString('utf8');
  }

  return { watch, unwatch, start, stop };
}

function walkDir(dir, baseRoot, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDir(fullPath, baseRoot, out);
    } else if (entry.isFile()) {
      const relPath = path.relative(baseRoot, fullPath).split(path.sep).join('/');
      out.push({ relPath, fullPath });
    }
  }
}

// Translates a small glob subset to a RegExp matching a '/'-joined relative
// path: '**/' matches zero or more full path segments, '**' matches any
// characters (including '/'), '*' matches any characters except '/', and
// '?' matches a single character except '/'.
function globToRegExp(glob) {
  const specials = /[.+^${}()|[\]\\]/;
  let re = '';
  let i = 0;
  while (i < glob.length) {
    if (glob.startsWith('**/', i)) {
      re += '(?:.*/)?';
      i += 3;
    } else if (glob.startsWith('**', i)) {
      re += '.*';
      i += 2;
    } else if (glob[i] === '*') {
      re += '[^/]*';
      i += 1;
    } else if (glob[i] === '?') {
      re += '[^/]';
      i += 1;
    } else {
      const ch = glob[i];
      re += specials.test(ch) ? '\\' + ch : ch;
      i += 1;
    }
  }
  return new RegExp('^' + re + '$');
}

module.exports = { createFsActivityWatcher };
