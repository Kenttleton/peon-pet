'use strict';

/**
 * The fixed common vocabulary of activity event types shared across all
 * agent adapters. An adapter maps whatever its underlying agent emits onto
 * this vocabulary; nothing outside an adapter should ever see agent-specific
 * event names.
 */
const EVENT_TYPES = new Set([
  'session.start',
  'session.end',
  'prompt.submit',
  'turn.end',
  'tool.start',
  'tool.end',
  'tool.failed',
  'permission.required',
  'compact.start',
  'subagent.start',
  'subagent.stop',
  'activity.seen',
  'state.sync',
]);

/**
 * Checks that an event conforms to the common vocabulary's shape: a known
 * `type`, a string `sessionId`, and string `agentId`/`toolUseId` when present.
 */
function isValidEvent(event) {
  if (!event || typeof event !== 'object') return false;
  if (!EVENT_TYPES.has(event.type)) return false;
  if (typeof event.sessionId !== 'string') return false;
  if (event.agentId !== undefined && typeof event.agentId !== 'string') return false;
  if (event.toolUseId !== undefined && typeof event.toolUseId !== 'string') return false;
  return true;
}

module.exports = { EVENT_TYPES, isValidEvent };
