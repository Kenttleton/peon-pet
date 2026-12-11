'use strict';

const http = require('http');

const EVENT_PATH = '/event';
const MAX_BODY_BYTES = 256 * 1024; // hook payloads are small JSON; never legitimately this large

/**
 * Generic, agent-blind local HTTP listener. It knows nothing about any
 * particular agent's hook payload shape or vocabulary: it only reads a
 * tagged envelope `{ agent: '<tag>', payload: {...} }`, looks up whichever
 * handler registered for that tag, and calls it directly with `payload`.
 * Interpreting `payload` is entirely the registered handler's (the
 * adapter's) job.
 */
function createHookListener() {
  const handlers = new Map(); // tag -> (rawPayload) => void
  let server = null;
  let port = null;

  function registerAgent(tag, handler) {
    handlers.set(tag, handler);
  }

  function start() {
    return new Promise((resolve, reject) => {
      server = http.createServer(onRequest);
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
    });
  }

  function stop() {
    return new Promise((resolve, reject) => {
      if (!server) { resolve(); return; }
      server.close((err) => {
        server = null;
        port = null;
        if (err) reject(err);
        else resolve();
      });
    });
  }

  function onRequest(req, res) {
    // A client aborting mid-upload (e.g. after we destroy() below, or disconnecting on
    // its own) must not crash the process via an unhandled 'error' event on either side
    // of the exchange.
    req.on('error', () => {});
    res.on('error', () => {});

    if (req.method !== 'POST' || req.url !== EVENT_PATH) {
      res.writeHead(404);
      res.end();
      return;
    }

    let body = '';
    let receivedBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_BODY_BYTES) {
        aborted = true;
        // This socket is about to be destroyed; tell the client not to
        // reuse it for another request.
        res.writeHead(400, { Connection: 'close' });
        // Delay tearing down the socket until the response has actually been
        // written, so the client gets the 400 instead of a bare connection reset.
        res.end(() => req.destroy());
        return;
      }
      body += chunk;
    });

    req.on('end', () => {
      if (aborted) return;

      let envelope;
      try {
        envelope = JSON.parse(body);
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }

      if (!envelope || typeof envelope !== 'object' || !envelope.agent || !envelope.payload) {
        res.writeHead(400);
        res.end();
        return;
      }

      const handler = handlers.get(envelope.agent);
      if (!handler) {
        res.writeHead(404);
        res.end();
        return;
      }

      // A handler's own interpretation of payload is entirely its business, including
      // throwing on a shape it doesn't expect — that must never take the listener (and
      // therefore every other registered agent's event delivery) down with it.
      try {
        handler(envelope.payload);
        res.writeHead(200);
      } catch {
        res.writeHead(500);
      }
      res.end();
    });
  }

  return {
    start,
    stop,
    registerAgent,
    get port() { return port; },
  };
}

module.exports = { createHookListener };
