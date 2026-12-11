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

// Advances an entry at most one phase per call. phaseEnteredAt always resets
// to `now` on advance (no carry across phases) so a config change to one
// phase's duration can never leak elapsed time into a different phase's
// clock — that's the whole point of phase isolation. Because phaseEnteredAt
// is reset to `now` and phaseMaxMs is always > 0, the loop's re-check always
// sees 0 < budgetMs and stops, so this never advances more than one phase in
// a single call. One consequence: after a long unobserved gap (e.g. the
// laptop was asleep), a single heartbeat tick crosses only one boundary;
// each remaining phase then needs its own full duration to elapse in real
// time before the next advance — the same as it would for a session that
// had been live the whole time. Nothing is skipped or fast-forwarded; a
// multi-boundary gap just resolves one phase at a time, over subsequent
// ticks, instead of all at once.
// Returns true when the entry has exceeded its cold budget and should be removed.
function advanceEntry(entry, now, cfg) {
  while (true) {
    const budgetMs = phaseMaxMs(entry.phase, cfg);
    if (now - entry.phaseEnteredAt < budgetMs) return false;
    const idx = PHASE_ORDER.indexOf(entry.phase);
    if (idx === PHASE_ORDER.length - 1) return true; // was 'cold', budget exceeded
    entry.phase = PHASE_ORDER[idx + 1];
    entry.phaseEnteredAt = now; // reset, not +=budgetMs — no carry across phases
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

// Two vocabularies share this one lookup, with no key collision between
// them: local activity events (from ClaudeCodeAdapter and any future agent
// adapter) use the common vocabulary (lib/activity-events.js)'s dotted
// names; peon-ping's local relay (polled by syncRemoteSessionsToTracker,
// for remote-session display) still passes through raw, unconverted
// Claude-Code-native hook event names — upgrading that relay is out of
// scope here, so its names are kept mapped directly rather than silently
// losing their reaction animations.
const EVENT_TO_ANIM = {
  // Common vocabulary (local events, via main.js's handleActivityEvent)
  'session.start':        'waking',
  'turn.end':             'celebrate',
  'prompt.submit':        'typing',
  'permission.required':  'alarmed',
  'tool.failed':          'annoyed',
  'compact.start':        'alarmed',

  // Claude-Code-native names (remote events, via peon-ping's relay)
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
