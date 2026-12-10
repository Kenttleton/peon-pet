'use strict';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidSessionId(id) {
  if (!id || typeof id !== 'string') return false;
  return UUID_RE.test(id);
}

const PHASE_ORDER = ['hot', 'warm', 'cold'];
const PHASE_DEFAULTS = { hot: 30, warm: 120, cold: 120 };

// A hand-edited config file bypasses the CLI's own `Number.isInteger(n) &&
// n > 0` validation, so a value can still be NaN, zero, negative, or
// fractional. Fall back to that phase's own default rather than letting
// garbage propagate into the phase budget.
function positiveIntegerOrDefault(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function phaseMaxMs(phase, cfg) {
  const raw = phase === 'hot' ? cfg.hotSeconds : phase === 'warm' ? cfg.warmSeconds : cfg.coldSeconds;
  return positiveIntegerOrDefault(raw, PHASE_DEFAULTS[phase]) * 1000;
}

// Advances an entry forward one phase at a time, looping so a single call can
// cross several boundaries (multi-boundary catch-up). Each new phase starts at
// the boundary time (previous phaseEnteredAt + that phase's budget), not at
// `now`, so catch-up across several phases charges each phase its full budget.
// Returns true when the entry has exceeded its cold budget and should be removed.
function advanceEntry(entry, now, cfg) {
  while (true) {
    const budgetMs = phaseMaxMs(entry.phase, cfg);
    if (now - entry.phaseEnteredAt < budgetMs) return false;
    const idx = PHASE_ORDER.indexOf(entry.phase);
    if (idx === PHASE_ORDER.length - 1) return true; // was 'cold', budget exceeded
    entry.phaseEnteredAt += budgetMs;
    entry.phase = PHASE_ORDER[idx + 1];
  }
}

function createSessionTracker() {
  const map = new Map();

  return {
    update(sessionId, timestamp = Date.now()) {
      map.set(sessionId, { lastActivity: timestamp, phase: 'hot', phaseEnteredAt: timestamp });
    },
    tick(now, cfg) {
      for (const [id, entry] of map) {
        if (advanceEntry(entry, now, cfg)) map.delete(id);
      }
    },
    clear() {
      map.clear();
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

// hot/warm/cold are mutually exclusive: each entry carries exactly one phase,
// so exactly one of the returned booleans is true per session.
function rankSessionStates(entries, maxCount) {
  return entries
    .sort((a, b) => b[1].lastActivity - a[1].lastActivity)
    .slice(0, maxCount)
    .map(([id, entry]) => ({
      id,
      hot: entry.phase === 'hot',
      warm: entry.phase === 'warm',
      cold: entry.phase === 'cold',
    }));
}

const EVENT_TO_ANIM = {
  SessionStart:       'waking',
  Stop:               'celebrate',
  UserPromptSubmit:   'typing',
  PermissionRequest:  'alarmed',
  PostToolUseFailure: 'annoyed',
  PreCompact:         'alarmed',
};

module.exports = {
  isValidSessionId,
  createSessionTracker,
  advanceEntry,
  rankSessionStates,
  EVENT_TO_ANIM,
};
