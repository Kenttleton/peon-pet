'use strict';

const http = require('http');

const EVENT_PATH = '/event';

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
    if (req.method !== 'POST' || req.url !== EVENT_PATH) {
      res.writeHead(404);
      res.end();
      return;
    }

    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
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

      handler(envelope.payload);
      res.writeHead(200);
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
