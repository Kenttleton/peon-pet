'use strict';

// Spawns Electron in its own process group so that Ctrl+C in the terminal
// delivers SIGINT only to this wrapper, not to the Electron process directly.
// Chromium intercepts SIGINT at the C++ level before Node.js can deliver it
// to process.on('SIGINT') handlers; SIGTERM is not intercepted and works fine.
// This wrapper converts SIGINT → SIGTERM so main.js gets a handleable signal.

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const readline = require('readline');

const APP_DIR = path.join(__dirname, '..');

// Chromium and macOS both write things straight to this process's stdio
// that have nothing to do with peon-pet's own code, in their own log
// formats rather than electron-log's [renderer:*] one — so when stdio was
// `inherit`ed directly, they landed in the terminal interleaved with real
// app output and looked like peon-pet errors:
//   - DevTools' inspector frontend (served from devtools://devtools/...,
//     a webContents our code never gets a handle on) always probes
//     Autofill.enable/Autofill.setAddresses CDP methods Electron doesn't
//     implement, and formatter_worker's console.assert calls log the same
//     way. Every line Chromium logs for it carries that devtools:// source.
//   - macOS's window server independently logs "Window move completed
//     without beginning" when a window is dragged while our always-on-top
//     transparent pet window is on screen (createWindow() in main.js).
// Drop just these known-benign lines so a genuine crash or error still
// reaches the terminal.
const NOISE_PATTERNS = [
  /source: devtools:\/\/devtools\//,
  /Warning: Window move completed without beginning/,
];

function filterNoise(readable, writable) {
  readline.createInterface({ input: readable }).on('line', (line) => {
    if (!NOISE_PATTERNS.some((re) => re.test(line))) writable.write(line + '\n');
  });
}

function launchElectron(extraArgs = []) {
  const electronBin = path.join(APP_DIR, 'node_modules', '.bin', 'electron');
  if (!fs.existsSync(electronBin)) {
    process.stderr.write('[peon-pet] Electron not found. Run: npm install\n');
    process.exit(1);
  }

  const child = spawn(electronBin, [APP_DIR, ...extraArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    windowsHide: false,
  });

  filterNoise(child.stdout, process.stdout);
  filterNoise(child.stderr, process.stderr);

  child.on('close', (code) => process.exit(code ?? 0));

  let exiting = false;
  function shutdown() {
    if (exiting) return;
    exiting = true;
    child.kill('SIGTERM');
  }

  process.on('SIGINT',  shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP',  shutdown);
}

module.exports = { launchElectron };
