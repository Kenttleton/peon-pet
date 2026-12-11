#!/usr/bin/env node
'use strict';

// Deliberately dumb: this script is invoked synchronously by Claude Code's
// own hook pipeline for several events, so it must NEVER hang, throw
// uncaught, or block meaningfully. It does no interpretation of the
// payload at all — it reads stdin, parses it as JSON, and forwards it
// verbatim to the hook listener (lib/hook-listener.js) under the
// 'claude-code' tag. All Claude-Code-specific interpretation lives in
// lib/claude-code-adapter.js, on the other side of that HTTP call.

const fs = require('fs');
const http = require('http');
const { getHookPortFilePath } = require('../lib/paths');

const REQUEST_TIMEOUT_MS = 200;
// Absolute backstop: whatever happens below (stdin never closing, some
// unforeseen hang in the request path), this process must still exit well
// within Claude Code's own hook timeout. Cleared on normal completion;
// unref()'d so it can never by itself keep the process alive.
const WATCHDOG_MS = 1000;
const watchdog = setTimeout(() => process.exit(0), WATCHDOG_MS);
if (typeof watchdog.unref === 'function') watchdog.unref();

function readPort() {
  try {
    const raw = fs.readFileSync(getHookPortFilePath(), 'utf8');
    const parsed = JSON.parse(raw);
    const port = parsed && parsed.port;
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function postEvent(port, payload) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ agent: 'claude-code', payload });

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/event',
        method: 'POST',
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        res.on('data', () => {}); // drain; the response is never acted on
        res.on('end', resolve);
        res.on('error', resolve);
      }
    );

    req.on('timeout', () => { req.destroy(); resolve(); });
    req.on('error', () => resolve());
    req.write(body);
    req.end();
  });
}

async function main() {
  const port = readPort();
  if (!port) return; // peon-pet isn't running, or hasn't started the listener yet

  const raw = await readStdin();

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }

  await postEvent(port, payload);
}

main()
  .catch(() => {})
  .finally(() => {
    clearTimeout(watchdog);
    process.exit(0);
  });
