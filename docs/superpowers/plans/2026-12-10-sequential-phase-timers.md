# Sequential Phase Timers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the cumulative-cutoff hot/warm/cold classification (one `age` compared against summed thresholds) with per-session, stateful sequential phase tracking (`phase` + `phaseEnteredAt`, each phase's duration read fresh from config) — so a live config change can only affect sessions currently in the changed phase, never retroactively reclassify or move a session backward.

**Architecture:** `lib/session-tracker.js`'s tracked value per session changes from a raw timestamp to `{ lastActivity, phase, phaseEnteredAt }`. A new pure function `advanceEntry(entry, now, cfg)` advances (loops forward through) phases as far as elapsed-time-in-current-phase exceeds that phase's own duration (read fresh from `cfg` each call), returning whether the entry should be pruned. `main.js`'s heartbeat calls a new `tracker.tick(now, cfg)` (which runs `advanceEntry` over every entry and removes pruned ones) in place of the old cumulative `tracker.prune(now - pruneMs)`; rendering reads each entry's already-known `phase` directly via a new `rankSessionStates(entries, maxCount)` in place of `buildSessionStates`'s age-vs-threshold math.

**Tech Stack:** Node.js, Jest.

**Spec:** `docs/superpowers/specs/2026-12-10-sequential-phase-timers-design.md` (supersedes `docs/superpowers/specs/2026-12-10-session-timing-dock-menu-devtools-design.md` §1 specifically)

## Global Constraints

- No cumulative/summed duration math anywhere in the new implementation — not `hotMs + warmMs`, not a cached combined cutoff, nothing. Each phase's bound is looked up fresh, alone, every time it's checked.
- `phaseEnteredAt` is touched only by (a) fresh activity (`tracker.update`, full reset to `hot`) or (b) the entry's own phase actually advancing inside `advanceEntry`. A config value changing must never touch it directly.
- A phase's duration bound (`hotSeconds`/`warmSeconds`/`coldSeconds`) is read fresh from the `cfg` object passed into `advanceEntry`/`tick` on every call — never cached on the entry, never cached in a module-level variable.
- Hand-edited config garbage (non-integer, non-positive, or non-numeric `hotSeconds`/`warmSeconds`/`coldSeconds`) must still fall back to that specific field's own default (30/120/120) — this guarantee existed in the superseded design (`positiveIntegerOrDefault`) and must carry over, not get silently dropped in the rewrite.
- Phases only ever move forward: `hot → warm → cold → pruned`. Nothing in the implementation may compare a session's current phase against an earlier phase's bound, or move a session backward.

## Review Focus

- **Isolation**: a session already in `cold`; `warm-seconds` is then changed (larger or smaller) while it's cold; the session's phase must stay `cold` — the change must have zero effect on it.
- **Early transition**: a session in `warm` whose elapsed-time-in-phase already exceeds a *newly lowered* `warm-seconds`; the very next `advanceEntry`/`tick` call must move it straight to `cold` (not wait out the old, larger duration).
- **Extension**: a session in `warm` whose elapsed-time-in-phase would have exceeded the *old* `warm-seconds` but does not exceed a *newly raised* one; it must stay `warm`.
- **Multi-boundary catch-up in one call**: a single `advanceEntry` call where elapsed-time-in-phase is large enough (or the configured durations small enough) to cross more than one phase boundary at once — it must land on the correct final phase (or be pruned), not stop at the first boundary crossed.
- **Hand-edited config garbage still falls back per-field**: a `cfg` with e.g. `warmSeconds: "abc"` (or `0`, a negative number, or a fractional number) must still resolve that phase's bound to the 120s default, not `NaN`/0/negative — ported forward from the superseded design's own guarantee, now implemented inside `advanceEntry`'s bound lookup instead of a separate `resolveSessionTimingMs`.

---

## Task 1: Rewrite `lib/session-tracker.js`

**Files:**
- Modify: `lib/session-tracker.js`
- Modify: `tests/session-tracker.test.js` (the `createSessionTracker`, `buildSessionStates`, and `resolveSessionTimingMs` describe blocks are rewritten/removed; `isValidSessionId` and `EVENT_TO_ANIM` blocks are untouched)

**Interfaces:**
- Consumes: none new (pure library change).
- Produces (replaces the module's current exports `buildSessionStates`/`resolveSessionTimingMs`, which are removed):
  - `createSessionTracker()` — same factory name, new internal shape. `update(sessionId, timestamp = Date.now())` now stores `{ lastActivity: timestamp, phase: 'hot', phaseEnteredAt: timestamp }` (always a full reset). `entries()` now yields `[sessionId, { lastActivity, phase, phaseEnteredAt }]` pairs (value is an object, not a number — this is a breaking change for Task 2's callers). New methods: `tick(now, cfg)` (runs `advanceEntry` over every tracked entry, deletes any that it says to prune) and `clear()` (removes every entry — replaces the old `prune(Infinity)` full-wipe use). The old `prune(cutoff)` method is removed entirely (its only two uses — periodic cutoff-pruning and the `Infinity` full-wipe — are replaced by `tick`/`clear` respectively). `size()`/`remove(sessionId)` unchanged.
  - `advanceEntry(entry, now, cfg) => boolean` — exported standalone (not just reachable via `tick`) so the Review Focus cases can be unit-tested directly against entry objects without going through the tracker. Mutates `entry.phase`/`entry.phaseEnteredAt` in place; returns `true` if the entry has advanced past `cold` (caller should remove it), `false` otherwise.
  - `rankSessionStates(entries, maxCount) => [{id, hot, warm, cold}]` — replaces `buildSessionStates`. Sorts by `lastActivity` descending, slices to `maxCount`, maps each already-phased entry to the three booleans the renderer expects (`hot: phase==='hot'`, etc.) — no age/threshold computation, since `phase` is already known.
  - `isValidSessionId`, `EVENT_TO_ANIM` — unchanged, still exported.

- [ ] **Step 1: Write the failing tests for `advanceEntry`**

Add a new `describe('advanceEntry', ...)` block to `tests/session-tracker.test.js`, replacing the old `describe('buildSessionStates', ...)` block's role (delete that old block entirely once this lands — see Step 5):

```js
describe('advanceEntry', () => {
  const CFG = { hotSeconds: 30, warmSeconds: 120, coldSeconds: 120 };

  function entryAt(phase, phaseEnteredAt, lastActivity = phaseEnteredAt) {
    return { lastActivity, phase, phaseEnteredAt };
  }

  test('stays in hot before hotSeconds elapses', () => {
    const e = entryAt('hot', 1_000_000);
    const pruned = advanceEntry(e, 1_000_000 + 29_000, CFG);
    expect(pruned).toBe(false);
    expect(e.phase).toBe('hot');
  });

  test('advances hot -> warm exactly when hotSeconds elapses, resetting phaseEnteredAt', () => {
    const e = entryAt('hot', 1_000_000);
    const now = 1_000_000 + 30_000;
    const pruned = advanceEntry(e, now, CFG);
    expect(pruned).toBe(false);
    expect(e.phase).toBe('warm');
    expect(e.phaseEnteredAt).toBe(now);
  });

  test('advances warm -> cold when warmSeconds elapses', () => {
    const e = entryAt('warm', 1_000_000);
    const now = 1_000_000 + 120_000;
    advanceEntry(e, now, CFG);
    expect(e.phase).toBe('cold');
    expect(e.phaseEnteredAt).toBe(now);
  });

  test('advances cold -> pruned when coldSeconds elapses', () => {
    const e = entryAt('cold', 1_000_000);
    const pruned = advanceEntry(e, 1_000_000 + 120_000, CFG);
    expect(pruned).toBe(true);
  });

  test('multi-boundary catch-up: one call crosses hot, warm, and cold at once', () => {
    const e = entryAt('hot', 1_000_000);
    // 30s (hot) + 120s (warm) + 120s (cold) = 270s total
    const pruned = advanceEntry(e, 1_000_000 + 270_000, CFG);
    expect(pruned).toBe(true);
  });

  test('isolation: a cold entry is unaffected by a change to warmSeconds', () => {
    const e = entryAt('cold', 1_000_000);
    const cfgWithHugeWarm = { ...CFG, warmSeconds: 999_999 };
    advanceEntry(e, 1_000_000 + 50_000, cfgWithHugeWarm); // nowhere near coldSeconds yet
    expect(e.phase).toBe('cold'); // unaffected — never moved backward into warm
  });

  test('early transition: lowering warmSeconds while already past the new bound advances immediately', () => {
    const e = entryAt('warm', 1_000_000);
    const now = 1_000_000 + 50_000; // 50s into warm
    const loweredCfg = { ...CFG, warmSeconds: 10 }; // new bound (10s) already exceeded
    advanceEntry(e, now, loweredCfg);
    expect(e.phase).toBe('cold');
  });

  test('extension: raising warmSeconds keeps an entry warm past the old bound', () => {
    const e = entryAt('warm', 1_000_000);
    const now = 1_000_000 + 150_000; // would have exceeded the old 120s warmSeconds
    const raisedCfg = { ...CFG, warmSeconds: 300 };
    advanceEntry(e, now, raisedCfg);
    expect(e.phase).toBe('warm'); // stays, because the new bound (300s) isn't exceeded yet
  });

  test('hand-edited garbage warmSeconds falls back to the 120s default', () => {
    const e = entryAt('warm', 1_000_000);
    const garbageCfg = { ...CFG, warmSeconds: 'abc' };
    advanceEntry(e, 1_000_000 + 119_000, garbageCfg);
    expect(e.phase).toBe('warm'); // 119s < fallback 120s default
    advanceEntry(e, 1_000_000 + 121_000, garbageCfg);
    expect(e.phase).toBe('cold'); // 121s > fallback 120s default
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- session-tracker`
Expected: FAIL — `advanceEntry` is not exported/defined yet.

- [ ] **Step 3: Implement `advanceEntry` and the new tracker shape in `lib/session-tracker.js`**

```js
const PHASE_ORDER = ['hot', 'warm', 'cold'];
const PHASE_DEFAULTS = { hot: 30, warm: 120, cold: 120 };

function positiveIntegerOrDefault(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function phaseMaxMs(phase, cfg) {
  const raw = phase === 'hot' ? cfg.hotSeconds : phase === 'warm' ? cfg.warmSeconds : cfg.coldSeconds;
  return positiveIntegerOrDefault(raw, PHASE_DEFAULTS[phase]) * 1000;
}

function advanceEntry(entry, now, cfg) {
  while (true) {
    const elapsedPhaseMs = now - entry.phaseEnteredAt;
    if (elapsedPhaseMs < phaseMaxMs(entry.phase, cfg)) return false;
    const idx = PHASE_ORDER.indexOf(entry.phase);
    if (idx === PHASE_ORDER.length - 1) return true; // was 'cold', budget exceeded
    entry.phase = PHASE_ORDER[idx + 1];
    entry.phaseEnteredAt = now;
  }
}
```

Rewrite `createSessionTracker()`:

```js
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
```

Remove `buildSessionStates` and `resolveSessionTimingMs` entirely (their logic is superseded by `advanceEntry`/`rankSessionStates`). Add `rankSessionStates`:

```js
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
```

Update `module.exports` to `{ isValidSessionId, createSessionTracker, advanceEntry, rankSessionStates, EVENT_TO_ANIM }`.

- [ ] **Step 4: Run the new tests to verify they pass**

Run: `npm test -- session-tracker`
Expected: `advanceEntry` tests PASS. The rest of the file still references the old shape and will fail — that's expected at this point, fixed in Step 5.

- [ ] **Step 5: Rewrite the remaining test blocks**

Replace the old `describe('createSessionTracker', ...)` block (it currently asserts on raw-timestamp values and calls the removed `prune(cutoff)`) with one matching the new object shape and API:

```js
describe('createSessionTracker', () => {
  const ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';

  test('starts empty', () => {
    expect(createSessionTracker().size()).toBe(0);
  });

  test('update() stores a full reset: hot phase, phaseEnteredAt at the given timestamp', () => {
    const tracker = createSessionTracker();
    tracker.update(ID, 1000);
    const [, entry] = tracker.entries()[0];
    expect(entry).toEqual({ lastActivity: 1000, phase: 'hot', phaseEnteredAt: 1000 });
  });

  test('a later update() fully resets an existing session back to hot', () => {
    const tracker = createSessionTracker();
    tracker.update(ID, 1000);
    tracker.tick(1000 + 300_000, { hotSeconds: 30, warmSeconds: 120, coldSeconds: 120 }); // -> cold
    tracker.update(ID, 400_000); // fresh activity
    const [, entry] = tracker.entries()[0];
    expect(entry.phase).toBe('hot');
    expect(entry.phaseEnteredAt).toBe(400_000);
  });

  test('tick() removes a session that has advanced past cold', () => {
    const tracker = createSessionTracker();
    tracker.update(ID, 1000);
    tracker.tick(1000 + 270_000, { hotSeconds: 30, warmSeconds: 120, coldSeconds: 120 });
    expect(tracker.size()).toBe(0);
  });

  test('tick() keeps a session that has not yet exceeded its current phase', () => {
    const tracker = createSessionTracker();
    tracker.update(ID, 1000);
    tracker.tick(1000 + 5_000, { hotSeconds: 30, warmSeconds: 120, coldSeconds: 120 });
    expect(tracker.size()).toBe(1);
  });

  test('clear() removes every tracked session', () => {
    const tracker = createSessionTracker();
    tracker.update(ID, 1000);
    tracker.update('a1b2c3d4-e5f6-7890-abcd-000000000002', 2000);
    tracker.clear();
    expect(tracker.size()).toBe(0);
  });

  test('entries() returns all tracked sessions', () => {
    const tracker = createSessionTracker();
    tracker.update(ID, 1000);
    tracker.update('a1b2c3d4-e5f6-7890-abcd-000000000002', 2000);
    expect(tracker.entries().length).toBe(2);
  });

  test('remove() deletes a tracked session', () => {
    const tracker = createSessionTracker();
    tracker.update(ID, 1000);
    tracker.remove(ID);
    expect(tracker.size()).toBe(0);
  });

  test('remove() only removes the specified session', () => {
    const tracker = createSessionTracker();
    const id2 = 'a1b2c3d4-e5f6-7890-abcd-000000000002';
    tracker.update(ID, 1000);
    tracker.update(id2, 2000);
    tracker.remove(ID);
    expect(tracker.entries()[0][0]).toBe(id2);
  });

  test('remove() on unknown id is a no-op', () => {
    const tracker = createSessionTracker();
    tracker.update(ID, 1000);
    tracker.remove('a1b2c3d4-e5f6-7890-abcd-000000000099');
    expect(tracker.size()).toBe(1);
  });
});
```

Replace the old `describe('buildSessionStates', ...)` block with `describe('rankSessionStates', ...)`, ported to pre-phased entries (construct `[id, {lastActivity, phase, phaseEnteredAt}]` tuples directly rather than relying on age/threshold computation):

```js
describe('rankSessionStates', () => {
  function entry(id, lastActivity, phase) {
    return [id, { lastActivity, phase, phaseEnteredAt: lastActivity }];
  }

  test('maps phase to the hot/warm/cold booleans', () => {
    const states = rankSessionStates([entry('a1b2c3d4-e5f6-7890-abcd-000000000001', 1000, 'hot')], 5);
    expect(states[0]).toEqual({ id: 'a1b2c3d4-e5f6-7890-abcd-000000000001', hot: true, warm: false, cold: false });
  });

  test('hot, warm, and cold are mutually exclusive — exactly one is true per session', () => {
    const states = rankSessionStates([
      entry('a1b2c3d4-e5f6-7890-abcd-000000000001', 3000, 'hot'),
      entry('a1b2c3d4-e5f6-7890-abcd-000000000002', 2000, 'warm'),
      entry('a1b2c3d4-e5f6-7890-abcd-000000000003', 1000, 'cold'),
    ], 5);
    for (const s of states) {
      expect([s.hot, s.warm, s.cold].filter(Boolean).length).toBe(1);
    }
  });

  test('returns most recently active first', () => {
    const id1 = 'a1b2c3d4-e5f6-7890-abcd-000000000001';
    const id2 = 'a1b2c3d4-e5f6-7890-abcd-000000000002';
    const states = rankSessionStates([entry(id1, 1000, 'hot'), entry(id2, 5000, 'hot')], 5);
    expect(states[0].id).toBe(id2);
    expect(states[1].id).toBe(id1);
  });

  test('caps result at maxCount', () => {
    const entries = [1, 2, 3, 4, 5, 6].map(i =>
      entry(`a1b2c3d4-e5f6-7890-abcd-00000000000${i}`, i * 1000, 'hot'));
    expect(rankSessionStates(entries, 5).length).toBe(5);
  });

  test('returns empty array for empty entries', () => {
    expect(rankSessionStates([], 5)).toEqual([]);
  });
});
```

Delete the entire `describe('resolveSessionTimingMs', ...)` block (the function no longer exists — its hand-edited-garbage-falls-back-to-default guarantee is now covered by `advanceEntry`'s own test above).

Update the `require` at the top of the test file to `const { isValidSessionId, createSessionTracker, advanceEntry, rankSessionStates, EVENT_TO_ANIM } = require('../lib/session-tracker');`.

- [ ] **Step 6: Run the full file's tests to verify they pass**

Run: `npm test -- session-tracker`
Expected: PASS, all blocks (`isValidSessionId`, `createSessionTracker`, `advanceEntry`, `rankSessionStates`, `EVENT_TO_ANIM`).

- [ ] **Step 7: Run the full suite**

Run: `npm test`
Expected: only `session-tracker` and (still-failing, fixed in Task 2) `main.js`-adjacent behavior affected — no other test file imports from `lib/session-tracker.js` directly, so this should otherwise be unaffected. Confirm.

- [ ] **Step 8: Commit**

```bash
git add lib/session-tracker.js tests/session-tracker.test.js
git commit -m "feat: replace cumulative-cutoff session timing with sequential per-phase tracking"
```

---

## Task 2: Wire `main.js` to the new tracker API

**Files:**
- Modify: `main.js`

**Interfaces:**
- Consumes: `createSessionTracker`, `advanceEntry` (used internally by the tracker, not called directly from `main.js`), `rankSessionStates` (Task 1).
- Produces: none new — this task only updates call sites to match Task 1's new shape.

No test file covers `main.js` directly (confirmed during the original session-timing plan — no `main.test.js` exists); verification here is manual.

- [ ] **Step 1: Update the import**

`main.js`'s `require('./lib/session-tracker')` destructure: remove `buildSessionStates, resolveSessionTimingMs`; add `rankSessionStates`.

- [ ] **Step 2: Delete the now-obsolete module-level timing variables and both resolution call sites**

Delete `let hotMs, warmMs, pruneMs;` (`main.js:319`). Delete `({ hotMs, warmMs, pruneMs } = resolveSessionTimingMs(raw));` from the `app.whenReady()` startup block (`main.js:1172` region) and `({ hotMs, warmMs, pruneMs } = resolveSessionTimingMs(cfg));` from `applyConfigHotReload()` (`main.js:818` region) — neither is needed anymore, since every tick reads config fresh.

- [ ] **Step 3: Update `sendSessionUpdate`**

`main.js:562`: `const sessions = buildSessionStates(tracker.entries(), now, hotMs, warmMs, 10);` → `const sessions = rankSessionStates(tracker.entries(), 10);`.

- [ ] **Step 4: Update the heartbeat's prune call**

`main.js:669`: `tracker.prune(now - pruneMs);` → `tracker.tick(now, cfgMgr.getAppConfig());`. Update the comment above the heartbeat block (`main.js:636-640`, currently says "prune sessions that have gone cold past pruneMs") to describe phase-based advancement instead of a cumulative cutoff.

- [ ] **Step 5: Update the `applyConfigHotReload` full-reset call**

`main.js:620`: `tracker.prune(Infinity);` → `tracker.clear();`.

- [ ] **Step 6: Fix the `SessionStart` dedup destructure**

`main.js` inside `handleSessionEvent`, the `SessionStart` dedup block (~line 540):
```js
const [oldId, oldTime] = existing[0];
if ((now - oldTime) < 5000) tracker.remove(oldId);
```
`entries()` now yields `[id, entry]` where `entry` is an object, not a number — update to:
```js
const [oldId, oldEntry] = existing[0];
if ((now - oldEntry.lastActivity) < 5000) tracker.remove(oldId);
```

- [ ] **Step 7: Manually verify**

```bash
npm run dev
```
Trigger a real Claude Code session (there is no synthetic dummy-session path for top-level session dots — `--spawn-test` only spawns dummy sub-agents, a different mechanism) and confirm a dot appears and renders hot (bright green). Run:
```bash
node bin/peon-pet.js hot-seconds 5
```
and confirm the dot transitions out of hot sooner than the 30s default, with no restart needed (same observable behavior the original session-timing plan verified, now via the new mechanism). Run `npm test` and confirm the full suite still passes (401/401 minus whatever Task 1 changed the count to, no regressions from these call-site updates).

- [ ] **Step 8: Commit**

```bash
git add main.js
git commit -m "feat: wire main.js to sequential per-phase session tracking"
```
