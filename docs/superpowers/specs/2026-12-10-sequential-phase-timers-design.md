# Sequential Phase Timers for Session Hot/Warm/Cold Tracking

**Date:** 2026-12-10

**Status:** Design — pending approval

**Supersedes:** `docs/superpowers/specs/2026-12-10-session-timing-dock-menu-devtools-design.md` §1 ("Session timing") and the corresponding parts of `docs/superpowers/plans/2026-12-10-session-timing-config.md` — specifically `resolveSessionTimingMs`'s cumulative-cutoff model. The CLI commands (`hot-seconds`/`warm-seconds`/`cold-seconds`), their config fields, and their validation are unaffected and still apply; only how `main.js`/`lib/session-tracker.js` turn those three numbers into hot/warm/cold classification changes.

## Intent and why

The shipped implementation computes one `age = now - lastActivity` and compares it against cumulative cutoffs (`warmMs = hotMs + warmSeconds*1000`, `pruneMs = warmMs + coldSeconds*1000`). For a session whose durations never change mid-flight, this produces the same transitions as three independent sequential timers — which is why it passed review. But it silently stops being "three timers" the moment a duration changes while a session is mid-lifecycle: because classification is recomputed fresh from one age value against freshly-summed cutoffs on every tick, a live config change can retroactively reclassify a session's phase based on time that already elapsed under the old thresholds — e.g. a session idle 40s (currently "warm" under `hotSeconds=30`) jumps back to "hot" the instant someone runs `hot-seconds 50`, because `age(40s) < newHotMs(50s)` is newly true. Three real sequential timers wouldn't do that.

The fix: track each session's current phase and when it entered that phase, and compare elapsed-time-in-phase against *only that phase's own duration*, read fresh from current config. This makes a duration change affect only sessions currently sitting in that specific phase, and makes phase transitions one-directional and isolated — exactly the property a real per-phase timer has.

## Goals

- Each phase (hot, warm, cold) is tracked as logically its own timer — no summed/cumulative cutoffs anywhere in the implementation.
- A session's `phaseEnteredAt` is a pure timestamp, touched only by (a) fresh activity (full reset to hot) or (b) the session's own phase actually advancing. It is never touched, reset, or recomputed because a config value changed.
- `phaseMax` (the duration bound for whichever phase a session is currently in) is never stored on the session — it's read fresh from current config every time it's checked, so a live duration change takes effect immediately for sessions currently in that phase.
- Changing a phase's duration can cause sessions currently in that phase to transition early (new max is now smaller than already-elapsed phase time) or stay longer (new max is now larger) — both are correct, intended outcomes, not bugs.
- **Isolation**: changing one phase's duration affects only sessions currently in that phase. A session that has already advanced past a phase is never moved backward into it, and a session that hasn't reached a phase yet is unaffected by changes to it, regardless of config changes in any order.
- Pruning (removal from the tracker) is just "phase advanced past cold" — the same mechanism as every other transition, not a separately-computed cumulative cutoff.

## Non-goals

- No change to the CLI commands (`hot-seconds`/`warm-seconds`/`cold-seconds`), their validation, or their config fields/defaults (30/120/120) — all of that is already shipped and correct, per the superseded plan's Tasks 2-3.
- No change to the renderer's consumption of hot/warm/cold (`renderer/app.mjs` reads the same three booleans either way).
- No real OS-level timers (`setTimeout` per session) — the existing poll-on-heartbeat architecture (a tick every 5s re-evaluating all tracked sessions) is kept; what changes is what each tick computes, not when it's computed.

## Anti-goals

- A config change silently reclassifying a session's phase based on time that elapsed under different thresholds (the bug this design fixes).
- A session moving backward through the phase chain for any reason.
- Reintroducing cumulative/summed duration math anywhere in the replacement implementation, even disguised as "compute the boundary once, cache it" — the whole point is that there is no single boundary value per session, only "current phase" + "current phase's own max, read fresh."

## Constraints

- Must still integrate with the existing heartbeat `setInterval` in `main.js` (same 5s tick cadence) and the existing `tracker.update(sessionId, now)` call sites (unchanged signature/call sites — only what happens inside the tracker changes).
- Must still feed the renderer the same three-boolean shape (`{hot, warm, cold}` per session) that `renderer/app.mjs` already consumes — this design changes how that's computed, not its output shape.
- `resolveSessionTimingMs`, and the module-level `hotMs`/`warmMs`/`pruneMs` variables in `main.js`, are deleted entirely — there is no cumulative-cutoff concept left anywhere to resolve or hot-reload.

## Approaches considered

1. **Cumulative cutoffs from one `lastActivity` timestamp** (shipped, being replaced). Simple, stateless, passed every test written against static config. Rejected: fails the isolation/no-retroactive-reclassification requirement the moment config changes mid-session, which is exactly the scenario `hot-seconds`/`warm-seconds`/`cold-seconds` being live-reloadable makes routine, not rare.
2. **Real per-session `setTimeout` chains**, one timer object per phase, explicitly rescheduled on every config change. Considered and rejected: the existing architecture polls on a 5s heartbeat rather than using Node timers for this kind of state (deliberately, since a browser/Electron environment with many sessions and sleep/wake cycles makes bare `setTimeout` fragile — clearing/rescheduling N timers on every config change is real complexity for no behavioral gain over option 3's poll-based equivalent).
3. **Stateful phase + phase-entry-timestamp, advanced on each poll tick.** Adopted. Each session stores `{ lastActivity, phase, phaseEnteredAt }`. A tick computes `elapsedPhaseMs = now - phaseEnteredAt` and compares it to `phaseMax(phase, currentConfig) * 1000`, looping forward (never backward) through phases — including off the end into "pruned" — reading the relevant duration fresh from config every time. This gets every property of "three independent timers" (no retroactive reclassification, no backward movement, early-transition/extension on a live config change) using the same poll-based architecture the codebase already has, with no new timer-lifecycle management.

## The design, as decided

### Per-session state (`lib/session-tracker.js`)

```js
// map: sessionId -> { lastActivity, phase, phaseEnteredAt }
// phase: 'hot' | 'warm' | 'cold' (absence from the map = pruned/never tracked)
```

`createSessionTracker()`'s `update(sessionId, timestamp = Date.now())` becomes a full reset on every call (fresh activity always means "start all over," per the existing design intent):

```js
update(sessionId, timestamp = Date.now()) {
  map.set(sessionId, { lastActivity: timestamp, phase: 'hot', phaseEnteredAt: timestamp });
}
```

### Advancement (replaces `buildSessionStates`'s cumulative-cutoff math)

```js
const PHASE_ORDER = ['hot', 'warm', 'cold']; // index+1 past 'cold' = pruned

function phaseMaxMs(phase, cfg) {
  const seconds = phase === 'hot' ? cfg.hotSeconds : phase === 'warm' ? cfg.warmSeconds : cfg.coldSeconds;
  return seconds * 1000;
}

// Advances one entry as far as it will go at `now`, given current `cfg`.
// Loops (not single-step) so a tick that crosses more than one boundary at
// once (e.g. a large live reduction in coldSeconds) still lands correctly.
// Returns true if the entry should be removed (advanced past cold).
function advanceEntry(entry, now, cfg) {
  while (true) {
    const idx = PHASE_ORDER.indexOf(entry.phase);
    const elapsedPhaseMs = now - entry.phaseEnteredAt;
    if (elapsedPhaseMs < phaseMaxMs(entry.phase, cfg)) return false; // still within this phase's own budget
    if (idx === PHASE_ORDER.length - 1) return true; // was 'cold', budget exceeded -> prune
    entry.phase = PHASE_ORDER[idx + 1];
    entry.phaseEnteredAt = now;
  }
}
```

**Isolation property, by construction:** `advanceEntry` only ever reads `phaseMaxMs(entry.phase, cfg)` — the duration for whichever phase the entry is *currently* in. A config change to a phase's duration has zero effect on an entry that has already moved past that phase (its `entry.phase` is no longer that phase, so that duration is never looked up for it again) and zero effect on an entry that hasn't reached it yet (same reason, in reverse). Only entries currently sitting in the changed phase are affected, and the effect (early transition or extension) is a pure, immediate consequence of comparing the unchanged `elapsedPhaseMs` against the new `phaseMaxMs`.

### Tick (`main.js`'s heartbeat, replaces the `buildSessionStates`/`tracker.prune` pair)

Each heartbeat tick: for every tracked entry, call `advanceEntry`; if it returns `true`, remove that session from the tracker (this *is* pruning — no separate cumulative `pruneMs` cutoff exists anymore). What's left after advancing is already correctly phased — rendering just reads `entry.phase` directly (`{hot: phase==='hot', warm: phase==='warm', cold: phase==='cold'}`), no classification math at render time.

`main.js`'s `resolveSessionTimingMs` call, and the module-level `hotMs`/`warmMs`/`pruneMs` variables it populated (at startup and inside `applyConfigHotReload()`), are deleted — there's nothing to "resolve" ahead of time anymore; every tick reads `cfgMgr.getAppConfig()` fresh and passes it straight into `advanceEntry`.

### Ranking/top-N (unchanged concern, re-homed)

`buildSessionStates`'s existing sort-by-recency-and-slice-to-`maxCount` behavior (used to pick which 10 sessions render as dots) is kept, just operating on already-phased entries instead of computing phase as part of the same pass — likely as a small separate pure helper so it stays independently testable from `advanceEntry`.

## Review Focus (for the implementation plan to pin tests to)

- **Isolation, exactly as specified in conversation:** a session already in `cold`; extend `warm-seconds` to a large value; confirm the session stays `cold` (does not move backward).
- **Early transition:** a session in `warm` with `elapsedPhaseMs` already past a *new, smaller* `warm-seconds`; confirm it advances to `cold` on the next tick (not stuck waiting for the old duration).
- **Extension:** a session in `warm` with `elapsedPhaseMs` that would have exceeded the *old* `warm-seconds` but not a *new, larger* one; confirm it stays `warm`.
- **Multi-boundary catch-up in one tick:** a large live reduction in multiple durations at once (or a long gap between ticks) causes an entry to cross more than one phase boundary in a single `advanceEntry` call; confirm it lands on the correct final phase (or gets pruned) rather than stopping at the first boundary.
- **Fresh activity always fully resets**, regardless of current phase (including from `cold`, one tick before pruning) — back to `hot`, `phaseEnteredAt = now`.

## What's left to the builder

- Exact new/changed exports from `lib/session-tracker.js` (whether `advanceEntry` is exported standalone for unit testing, or only reachable via a tracker-level method like `tracker.tick(now, cfg)` that advances+prunes every entry in one call — the latter is probably the right shape for `main.js` to call, with `advanceEntry`'s logic as an internal, separately unit-testable pure function).
- Whether the existing `tests/session-tracker.test.js` tests for the old `resolveSessionTimingMs`/`buildSessionStates` get deleted outright or adapted — given the model changed entirely, deletion-and-rewrite is likely cleaner than adaptation.
- The small ranking/top-N helper's exact signature, decoupled from phase computation per "Ranking/top-N" above.
