'use strict';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidSessionId(id) {
  if (!id || typeof id !== 'string') return false;
  return UUID_RE.test(id);
}

function createSessionTracker() {
  const map = new Map();

  return {
    update(sessionId, timestamp = Date.now()) {
      map.set(sessionId, timestamp);
    },
    prune(cutoff) {
      for (const [id, t] of map) {
        if (t < cutoff) map.delete(id);
      }
    },
    size() {
      return map.size;
    },
    entries() {
      return [...map.entries()];
    },
    remove(sessionId) {
      map.delete(sessionId);
    },
  };
}

// hot/warm/cold are mutually exclusive tiers of the same age cutoff, not
// independent thresholds — a hot session is never also warm, so callers can
// rely on exactly one being true (and hot+warm+cold counts summing to the
// session count) instead of re-deriving "cold" as the absence of both.
function buildSessionStates(entries, now, hotMs, warmMs, maxCount) {
  return entries
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxCount)
    .map(([id, t]) => {
      const age = now - t;
      const hot = age < hotMs;
      const warm = !hot && age < warmMs;
      return { id, hot, warm, cold: !hot && !warm };
    });
}

const EVENT_TO_ANIM = {
  SessionStart:       'waking',
  Stop:               'celebrate',
  UserPromptSubmit:   'typing',
  PermissionRequest:  'alarmed',
  PostToolUseFailure: 'annoyed',
  PreCompact:         'alarmed',
};

module.exports = { isValidSessionId, createSessionTracker, buildSessionStates, EVENT_TO_ANIM };
