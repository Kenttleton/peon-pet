'use strict';

const {
  isValidSessionId,
  createSessionTracker,
  advanceEntry,
  rankSessionStates,
  EVENT_TO_ANIM,
} = require('../lib/session-tracker');

// ─── isValidSessionId ─────────────────────────────────────────────────────────

describe('isValidSessionId', () => {
  test('accepts a lowercase UUID', () => {
    expect(isValidSessionId('a1b2c3d4-e5f6-7890-abcd-ef1234567890')).toBe(true);
  });

  test('accepts an uppercase UUID', () => {
    expect(isValidSessionId('A1B2C3D4-E5F6-7890-ABCD-EF1234567890')).toBe(true);
  });

  test('accepts a mixed-case UUID', () => {
    expect(isValidSessionId('550e8400-e29b-41d4-A716-446655440000')).toBe(true);
  });

  test('rejects a short string', () => {
    expect(isValidSessionId('x')).toBe(false);
  });

  test('rejects a numeric string', () => {
    expect(isValidSessionId('12345')).toBe(false);
  });

  test('rejects "test-123"', () => {
    expect(isValidSessionId('test-123')).toBe(false);
  });

  test('rejects null', () => {
    expect(isValidSessionId(null)).toBe(false);
  });

  test('rejects undefined', () => {
    expect(isValidSessionId(undefined)).toBe(false);
  });

  test('rejects empty string', () => {
    expect(isValidSessionId('')).toBe(false);
  });

  test('rejects UUID with wrong group lengths', () => {
    expect(isValidSessionId('a1b2c3d4-e5f6-7890-abcd-ef123456789')).toBe(false);
  });
});

// ─── advanceEntry ─────────────────────────────────────────────────────────────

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

  test('a single call advances at most one phase, even when elapsed time spans several budgets', () => {
    const e = entryAt('hot', 1_000_000);
    const pruned = advanceEntry(e, 1_000_000 + 270_000, CFG); // spans hot+warm+cold combined
    expect(pruned).toBe(false);
    expect(e.phase).toBe('warm'); // only one step forward, not all the way to pruned
  });

  test("full catch-up after a long gap takes one additional call per remaining phase, once each phase's own time elapses", () => {
    const e = entryAt('hot', 1_000_000);
    advanceEntry(e, 1_000_000 + 270_000, CFG); // -> warm, phaseEnteredAt resets to 1_270_000
    expect(e.phase).toBe('warm');
    // Calling again with the SAME `now` makes no further progress: phaseEnteredAt
    // was just reset to that same `now`, so elapsed-in-phase is 0 — this is the
    // direct consequence of "no carry": each step consumes the gap that produced it.
    advanceEntry(e, 1_000_000 + 270_000, CFG);
    expect(e.phase).toBe('warm');
    // Only once warmSeconds has genuinely elapsed from the reset point does the
    // next call advance it again — this is what a heartbeat tick arriving once
    // that time has passed would see.
    advanceEntry(e, 1_270_000 + 120_000, CFG); // -> cold, phaseEnteredAt resets to 1_390_000
    expect(e.phase).toBe('cold');
    // Likewise, cold needs its own full budget to elapse from ITS reset point.
    const pruned = advanceEntry(e, 1_390_000 + 120_000, CFG);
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

  test('hand-edited warmSeconds: 0 falls back to the 120s default', () => {
    const e = entryAt('warm', 1_000_000);
    const garbageCfg = { ...CFG, warmSeconds: 0 };
    advanceEntry(e, 1_000_000 + 119_000, garbageCfg);
    expect(e.phase).toBe('warm'); // 119s < fallback 120s default
    advanceEntry(e, 1_000_000 + 121_000, garbageCfg);
    expect(e.phase).toBe('cold'); // 121s > fallback 120s default
  });

  test('hand-edited negative warmSeconds falls back to the 120s default', () => {
    const e = entryAt('warm', 1_000_000);
    const garbageCfg = { ...CFG, warmSeconds: -5 };
    advanceEntry(e, 1_000_000 + 119_000, garbageCfg);
    expect(e.phase).toBe('warm'); // 119s < fallback 120s default
    advanceEntry(e, 1_000_000 + 121_000, garbageCfg);
    expect(e.phase).toBe('cold'); // 121s > fallback 120s default
  });

  test('hand-edited fractional warmSeconds falls back to the 120s default', () => {
    const e = entryAt('warm', 1_000_000);
    const garbageCfg = { ...CFG, warmSeconds: 1.5 };
    advanceEntry(e, 1_000_000 + 119_000, garbageCfg);
    expect(e.phase).toBe('warm'); // 119s < fallback 120s default
    advanceEntry(e, 1_000_000 + 121_000, garbageCfg);
    expect(e.phase).toBe('cold'); // 121s > fallback 120s default
  });
});

// ─── createSessionTracker ─────────────────────────────────────────────────────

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

  test('tick() advances at most one phase per call, even across a large gap', () => {
    const tracker = createSessionTracker();
    tracker.update(ID, 1000);
    tracker.tick(1000 + 270_000, { hotSeconds: 30, warmSeconds: 120, coldSeconds: 120 });
    const [, entry] = tracker.entries()[0];
    expect(entry.phase).toBe('warm'); // one step forward, not removed
  });

  test('tick() removes a session once it has genuinely exceeded its cold budget', () => {
    const tracker = createSessionTracker();
    const cfg = { hotSeconds: 30, warmSeconds: 120, coldSeconds: 120 };
    tracker.update(ID, 1000);
    tracker.tick(1000 + 270_000, cfg); // -> warm (phaseEnteredAt resets to 271_000)
    tracker.tick(1000 + 270_000 + 120_000, cfg); // -> cold (resets to 391_000)
    tracker.tick(1000 + 270_000 + 120_000 + 120_000, cfg); // -> pruned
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

// ─── rankSessionStates ────────────────────────────────────────────────────────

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

// ─── EVENT_TO_ANIM ────────────────────────────────────────────────────────────

describe('EVENT_TO_ANIM', () => {
  // Common vocabulary (local events, via main.js's handleActivityEvent)
  test('session.start maps to waking', () => {
    expect(EVENT_TO_ANIM['session.start']).toBe('waking');
  });

  test('turn.end maps to celebrate', () => {
    expect(EVENT_TO_ANIM['turn.end']).toBe('celebrate');
  });

  test('prompt.submit maps to typing', () => {
    expect(EVENT_TO_ANIM['prompt.submit']).toBe('typing');
  });

  test('permission.required maps to alarmed', () => {
    expect(EVENT_TO_ANIM['permission.required']).toBe('alarmed');
  });

  test('tool.failed maps to annoyed', () => {
    expect(EVENT_TO_ANIM['tool.failed']).toBe('annoyed');
  });

  test('compact.start maps to alarmed', () => {
    expect(EVENT_TO_ANIM['compact.start']).toBe('alarmed');
  });

  // Claude-Code-native names (remote events, via peon-ping's relay, which
  // still passes through raw unconverted hook event names)
  test('SessionStart maps to waking', () => {
    expect(EVENT_TO_ANIM['SessionStart']).toBe('waking');
  });

  test('Stop maps to celebrate', () => {
    expect(EVENT_TO_ANIM['Stop']).toBe('celebrate');
  });

  test('UserPromptSubmit maps to typing', () => {
    expect(EVENT_TO_ANIM['UserPromptSubmit']).toBe('typing');
  });

  test('PermissionRequest maps to alarmed', () => {
    expect(EVENT_TO_ANIM['PermissionRequest']).toBe('alarmed');
  });

  test('PostToolUseFailure maps to annoyed', () => {
    expect(EVENT_TO_ANIM['PostToolUseFailure']).toBe('annoyed');
  });

  test('PreCompact maps to alarmed', () => {
    expect(EVENT_TO_ANIM['PreCompact']).toBe('alarmed');
  });

  test('unknown event returns undefined', () => {
    expect(EVENT_TO_ANIM['UnknownEvent']).toBeUndefined();
  });
});
