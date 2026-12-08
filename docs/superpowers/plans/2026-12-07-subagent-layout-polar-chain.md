# Sub-Agent Layout Polar Chain Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `main.js`'s fixed-screen-corner sub-agent stack, its blunt "drop anything past 5" capacity model, and `lib/jsonl-watcher.js`'s subagent despawn false-positive with: a tracked-roster + ranking + reconciliation system, a data-only chain-relative-polar layout engine, bundled `radial`/`linear-{left,right,top,bottom}` layout files, and the CLI surface to select/tune them.

**Architecture:** Two new pure, Electron-free `lib/` modules carry the logic that doesn't need a real window: `lib/subagent-ranking.js` (which known-running sub-agents get a window, and which currently-windowed ones must give it up) and a layout pair — `lib/subagent-layout-file.js` (load + validate a layout JSON, mirroring `lib/ceap-manifest.js`'s `loadManifestFromDir` pattern) and `lib/subagent-layout-engine.js` (resolve a validated layout's slots into actual pixel positions via memoized recursion over the `relativeTo` chain). `main.js` tracks every known-running sub-agent in a plain `Map` independent of whether it currently has a `BrowserWindow`, consumes the engine to position whichever ones do, and applies z-order via `moveAbove`. `lib/jsonl-watcher.js` gains a `SubagentActivity` event (emitted on every new line for an already-started sub-agent, not just its first) so ranking has real recency data, and its foreground despawn false-positive is fixed in the same pass since it's the same code path.

**Tech Stack:** Node.js (CommonJS `'use strict'`), existing `lib/window-manager.js` (unchanged — still owns real-window visibility/position/drag state; this plan calls `moveAbove` directly on the `BrowserWindow` references `main.js` already holds, not through `WindowManager`, since z-order isn't part of that class's state model), existing `lib/config-manager.js`, existing `lib/paths.js`, Jest 30 (node environment).

**Spec:** `docs/superpowers/specs/2026-12-07-subagent-layout-polar-chain-design.md` (supersedes the three specs/plans this topic had before — see that doc's own "Supersedes" list).

## Global Constraints

- Positions are computed relative to the main window's **live** bounds (`win.getBounds()`) and the active layout's **live, independently-scaled** sub-agent size (`subAgentWindowScale`, never multiplied by `main_window_scale`) — this is the whole point of the redesign; a task that reintroduces a frozen pixel margin or couples the two scales together is wrong.
- `subAgentMargin` (existing `lib/config-manager.js` field, default `12`) is dead — remove it, do not fold it into the new formula.
- The old `MAX_SUB_AGENT_WINDOWS = 5` constant and `SUB_AGENT_BASE_Y_OFFSET` are dead — remove both. The only cap is `Math.min(activeLayout.slots.length, subAgentLimit ?? Infinity)`.
- **No drag-to-reposition.** Sub-agent windows stay `isDraggable: false`. Customization is copying/hand-editing a layout JSON file, the same as a pet pack — no live-saved "current" layout, no `save` CLI command.
- `lib/subagent-layout-engine.js`'s resolver trusts its input is already valid (per `lib/subagent-layout-file.js`'s validation) — it does not need to re-detect cycles defensively; `lib/ceap-manifest.js`'s `resolvePack` makes the same assumption about `validateManifest` having already run.
- Array order in a layout's `slots` is rank/fill order (which real sub-agent occupies which slot), completely independent of the `relativeTo` dependency graph — a task must not assume slot `i` can only depend on slot `j < i`.

## Review Focus

- **A sub-agent that's demoted (ranked out, window destroyed) and later re-promoted must not have lost its activity history.** The tracked-roster `Map` is keyed independently of window existence; demotion must only remove the window/`WindowManager` entry, never the roster entry. Covered in Task 8.
- **`subAgentLimit: 0` must actually produce zero sub-agent windows**, not just an empty rank list that some other code path ignores — and should short-circuit the roster-tracking subscription entirely rather than silently computing an empty set every time. Covered in Task 8.
- **A layout file with a cycle, or a component disconnected from main, must be rejected at load time with a clear error** — not accepted and then crash or infinite-loop during resolution. Covered in Task 4.
- **Main window resize (not just move) must reposition sub-agents** — the formula depends on `mainBounds.width`, which a scale change or category-driven resize changes without firing `move`. Covered in Task 8.
- **Two sub-agents with identical `lastActivity` must not thrash slots every reconciliation tick** — stable sort, tie-break by insertion order. Covered in Task 1.

---

## File Structure

- **Create `lib/subagent-ranking.js`** — `rankSubagents`, `reconcileSubagentWindows`.
- **Create `tests/subagent-ranking.test.js`**.
- **Modify `lib/jsonl-watcher.js`** — fix the foreground despawn false-positive; add `SubagentActivity` emission.
- **Modify `tests/jsonl-watcher.test.js`** — rewrite the two tests asserting the old blanket-clear behavior; add `SubagentActivity`/real-stop tests.
- **Modify `lib/paths.js`** — add `getBundledSubagentLayoutsDir`/`getCustomSubagentLayoutsDir`.
- **Modify `lib/config-manager.js`** — remove `subAgentMargin`; add `subAgentLayout` (default `'radial'`), `subAgentWindowScale` (default `0.5`), `subAgentLimit` (default `null` = unlimited).
- **Modify `tests/config-manager.test.js`**.
- **Create `lib/subagent-layout-file.js`** — `loadLayoutFromDir(dir)`, `validateLayout(layout)`.
- **Create `tests/subagent-layout-file.test.js`**.
- **Create `lib/subagent-layout-engine.js`** — `resolveSlotPositions(layout, { mainBounds, subSize })`.
- **Create `tests/subagent-layout-engine.test.js`**.
- **Create `renderer/subagent-layouts/{radial,linear-left,linear-right,linear-top,linear-bottom}.json`**.
- **Create `lib/cli/subagent-layout.js`** — `list`/`use`, mirroring `lib/cli/packs.js`.
- **Modify `lib/cli/settings.js`** — add `subagent-scale [value]`, `subagent-limit [value]`.
- **Modify `main.js`** — replace `subAgentCreatedAt`/`MAX_SUB_AGENT_WINDOWS`/`SUB_AGENT_BASE_Y_OFFSET`/`repositionSubAgentWindows`'s fixed-stack math with the tracked roster + engine + z-order application; load the active layout file at startup and on hot-reload.
- **Modify `docs/superpowers/plans/2026-10-01-renderer-rewrite-feature-test-plan.md`** — manual QA entries under Section 6.

---

### Task 1: Ranking and reconciliation (`lib/subagent-ranking.js`)

**Files:**
- Create: `lib/subagent-ranking.js`
- Test: `tests/subagent-ranking.test.js`

**Interfaces:**
- Produces: `rankSubagents(entries: Array<{key: string, lastActivity: number}>, maxSlots: number): string[]` — up to `maxSlots` keys, most recently active first, stable on exact ties (preserves `entries`' relative order).
- Produces: `reconcileSubagentWindows(currentWindowKeys: string[], rankedKeys: string[]): {toCreate: string[], toDestroy: string[]}`.
- Consumes: nothing.

- [ ] **Step 1: Write the failing tests**

```js
const { rankSubagents, reconcileSubagentWindows } = require('../lib/subagent-ranking');

test('rankSubagents returns empty array for empty entries', () => {
  expect(rankSubagents([], 3)).toEqual([]);
});

test('rankSubagents orders by lastActivity descending', () => {
  const entries = [{ key: 'a', lastActivity: 100 }, { key: 'b', lastActivity: 300 }, { key: 'c', lastActivity: 200 }];
  expect(rankSubagents(entries, 3)).toEqual(['b', 'c', 'a']);
});

test('rankSubagents caps at maxSlots', () => {
  const entries = [{ key: 'a', lastActivity: 100 }, { key: 'b', lastActivity: 300 }, { key: 'c', lastActivity: 200 }];
  expect(rankSubagents(entries, 2)).toEqual(['b', 'c']);
});

test('rankSubagents returns empty array when maxSlots is 0', () => {
  const entries = [{ key: 'a', lastActivity: 100 }];
  expect(rankSubagents(entries, 0)).toEqual([]);
});

test('rankSubagents preserves input order on exact ties', () => {
  const entries = [{ key: 'first', lastActivity: 500 }, { key: 'second', lastActivity: 500 }];
  expect(rankSubagents(entries, 2)).toEqual(['first', 'second']);
});

test('reconcileSubagentWindows: both empty', () => {
  expect(reconcileSubagentWindows([], [])).toEqual({ toCreate: [], toDestroy: [] });
});

test('reconcileSubagentWindows: new rank entry not yet windowed', () => {
  expect(reconcileSubagentWindows([], ['a'])).toEqual({ toCreate: ['a'], toDestroy: [] });
});

test('reconcileSubagentWindows: windowed entry fell out of rank', () => {
  expect(reconcileSubagentWindows(['a'], [])).toEqual({ toCreate: [], toDestroy: ['a'] });
});

test('reconcileSubagentWindows: unchanged entries are in neither list', () => {
  expect(reconcileSubagentWindows(['a', 'b'], ['a', 'b'])).toEqual({ toCreate: [], toDestroy: [] });
});

test('reconcileSubagentWindows: simultaneous promotion and demotion', () => {
  expect(reconcileSubagentWindows(['a', 'b'], ['b', 'c'])).toEqual({ toCreate: ['c'], toDestroy: ['a'] });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- tests/subagent-ranking.test.js`
Expected: FAIL with "Cannot find module '../lib/subagent-ranking'"

- [ ] **Step 3: Implement `lib/subagent-ranking.js`**

`rankSubagents`: `entries.slice().sort((a, b) => b.lastActivity - a.lastActivity).slice(0, Math.max(0, maxSlots)).map(e => e.key)` — V8's sort is stable, satisfying the tie-order requirement.
`reconcileSubagentWindows`: two `Set`s, filter each source array against the other's set.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- tests/subagent-ranking.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add lib/subagent-ranking.js tests/subagent-ranking.test.js
git commit -m "feat: add sub-agent ranking and window reconciliation"
```

---

### Task 2: Fix foreground despawn false-positive, add `SubagentActivity`

**Files:**
- Modify: `lib/jsonl-watcher.js`
- Modify: `tests/jsonl-watcher.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `'subagent-event'` now also fires `event: 'SubagentActivity'` (same `{sessionId, parentToolId, event}` shape) on every new line for an already-started foreground subagent, and on every new line read for a background subagent file. Task 8 listens for this.

- [ ] **Step 1: Rewrite the two tests asserting the old blanket-clear behavior**

Find `tests/jsonl-watcher.test.js`'s `'Stop clears active foreground subagents'` and `'SubagentStop is emitted for each active subagent on turn_duration'` (both assert a `turn_duration` record stops every active foreground subagent). Replace with:

```js
test('turn_duration does NOT stop active foreground subagents', () => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  setupFs({ lines: [
    { type: 'progress', parentToolUseID: 'ptool-1', data: { type: 'agent_progress' } },
    { type: 'system', subtype: 'turn_duration' },
  ] });
  const w = new JsonlWatcher();
  const subEvents = collect(w, 'subagent-event');
  w.start();
  w.stop();
  expect(subEvents.some(e => e.event === 'SubagentStop')).toBe(false);
});

test('a tool_result matching an active parentToolId emits SubagentStop for that one only', () => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  setupFs({ lines: [
    { type: 'progress', parentToolUseID: 'ptool-a', data: { type: 'agent_progress' } },
    { type: 'progress', parentToolUseID: 'ptool-b', data: { type: 'agent_progress' } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ptool-a' }] } },
  ] });
  const w = new JsonlWatcher();
  const subEvents = collect(w, 'subagent-event');
  w.start();
  w.stop();
  expect(subEvents.filter(e => e.event === 'SubagentStop').map(e => e.parentToolId)).toEqual(['ptool-a']);
});
```

- [ ] **Step 2: Add `SubagentActivity` tests**

```js
test('a second agent_progress line for an already-started subagent emits SubagentActivity', () => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  setupFs({ lines: [
    { type: 'progress', parentToolUseID: 'ptool-1', data: { type: 'agent_progress' } },
    { type: 'progress', parentToolUseID: 'ptool-1', data: { type: 'agent_progress' } },
  ] });
  const w = new JsonlWatcher();
  const subEvents = collect(w, 'subagent-event');
  w.start();
  w.stop();
  expect(subEvents.some(e => e.event === 'SubagentActivity' && e.parentToolId === 'ptool-1')).toBe(true);
});
```

Add the background-file equivalent next to the existing `'subagent emits SubagentStop after 5 s of inactivity'` test, reusing that `describe` block's `setupFs({ subagentFiles: [...] })` pattern — a second line appended to the fixture file should emit `SubagentActivity`.

- [ ] **Step 3: Run tests to verify the new/changed ones fail**

Run: `npm test -- tests/jsonl-watcher.test.js`
Expected: FAIL on the new/rewritten assertions; everything else in the file still passes.

- [ ] **Step 4: Implement the fix**

In `_handleSystem`'s `turn_duration` branch: delete the loop that emits `SubagentStop` for every `state.activeSubagentToolIds` entry and the `.clear()` call — `turn_duration` must not touch subagent state.

In `_handleUser`: inside the existing `tool_result` matching loop, add: if `state.activeSubagentToolIds.has(item.tool_use_id)`, emit `SubagentStop` and delete it from the set.

In `_handleProgress`: keep the first-sight `SubagentStart` emission; also emit `SubagentActivity` unconditionally on every `agent_progress` record.

In `_watchSubagentFile`'s `readNew`: alongside `if (hadNew) resetStaleTimer();`, also emit `SubagentActivity` when `hadNew` is true.

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test -- tests/jsonl-watcher.test.js`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add lib/jsonl-watcher.js tests/jsonl-watcher.test.js
git commit -m "fix: stop clearing all active sub-agents on every turn, add SubagentActivity"
```

---

### Task 3: Config fields

**Files:**
- Modify: `lib/paths.js`
- Modify: `lib/config-manager.js`
- Modify: `tests/config-manager.test.js`

**Interfaces:**
- Produces: `getBundledSubagentLayoutsDir()`, `getCustomSubagentLayoutsDir()` (both mirror `getBundledPacksDir`/`getCustomPacksDir`). `getAppConfig()` now returns `subAgentLayout` (string, default `'radial'`), `subAgentWindowScale` (number, default `0.5`), `subAgentLimit` (number or `null`, default `null`) — and no longer returns `subAgentMargin`.
- Consumes: nothing from other tasks.

- [ ] **Step 1: Write the failing tests**

```js
// lib/paths.test.js-style additions, or inline in config-manager.test.js if no paths test file exists yet
test('getBundledSubagentLayoutsDir points at renderer/subagent-layouts', () => {
  expect(getBundledSubagentLayoutsDir()).toBe(path.join(__dirname, '..', 'renderer', 'subagent-layouts'));
});

test('getCustomSubagentLayoutsDir points at ~/.openpeon/subagent-layouts', () => {
  expect(getCustomSubagentLayoutsDir()).toBe(path.join(os.homedir(), '.openpeon', 'subagent-layouts'));
});
```

```js
// tests/config-manager.test.js additions
test('getAppConfig defaults subAgentLayout to radial', () => {
  expect(new ConfigManager().getAppConfig().subAgentLayout).toBe('radial');
});

test('getAppConfig persists a custom subAgentLayout name', () => {
  fs.writeFileSync(TEST_CFG_PATH, JSON.stringify({ subAgentLayout: 'linear-top' }));
  expect(new ConfigManager().getAppConfig().subAgentLayout).toBe('linear-top');
});

test('getAppConfig defaults subAgentWindowScale to 0.5', () => {
  expect(new ConfigManager().getAppConfig().subAgentWindowScale).toBe(0.5);
});

test('getAppConfig defaults subAgentLimit to null', () => {
  expect(new ConfigManager().getAppConfig().subAgentLimit).toBeNull();
});

test('getAppConfig persists a set subAgentLimit', () => {
  fs.writeFileSync(TEST_CFG_PATH, JSON.stringify({ subAgentLimit: 2 }));
  expect(new ConfigManager().getAppConfig().subAgentLimit).toBe(2);
});

test('getAppConfig persists subAgentLimit of 0 (not treated as unset)', () => {
  fs.writeFileSync(TEST_CFG_PATH, JSON.stringify({ subAgentLimit: 0 }));
  expect(new ConfigManager().getAppConfig().subAgentLimit).toBe(0);
});

test('getAppConfig no longer returns subAgentMargin', () => {
  expect(new ConfigManager().getAppConfig().subAgentMargin).toBeUndefined();
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- tests/config-manager.test.js`
Expected: FAIL — new fields undefined, `subAgentMargin` still present.

- [ ] **Step 3: Implement**

`lib/paths.js`: add `getBundledSubagentLayoutsDir() { return path.join(__dirname, '..', 'renderer', 'subagent-layouts'); }` and `getCustomSubagentLayoutsDir() { return path.join(os.homedir(), '.openpeon', 'subagent-layouts'); }`, export both.

`lib/config-manager.js`'s `getAppConfig()`: remove the `subAgentMargin` line; add:
```js
subAgentLayout:      raw.subAgentLayout      ?? 'radial',
subAgentWindowScale: raw.subAgentWindowScale  ?? 0.5,
subAgentLimit:       raw.subAgentLimit        ?? null,
```
Note `?? null` correctly preserves an explicit `0` (nullish coalescing only falls through on `null`/`undefined`, not `0`), satisfying the "limit of 0 means disabled, not unset" requirement.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- tests/config-manager.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add lib/paths.js lib/config-manager.js tests/config-manager.test.js
git commit -m "feat: add subAgentLayout/subAgentWindowScale/subAgentLimit config fields"
```

---

### Task 4: Layout file loading and validation (`lib/subagent-layout-file.js`)

**Files:**
- Create: `lib/subagent-layout-file.js`
- Test: `tests/subagent-layout-file.test.js`

**Interfaces:**
- Produces: `validateLayout(layout): string[]` — array of human-readable error strings, empty if valid. `loadLayoutFromDir(dir): object|null` — reads `<dir>/<name-implied-by-caller? no — see below>`; mirrors `lib/ceap-manifest.js`'s `loadManifestFromDir(dir)` exactly: reads a fixed filename, `JSON.parse`s it, runs `validateLayout`, throws `Error` with the joined bullet list if invalid, returns `null` on `ENOENT`, returns the parsed object otherwise. **Difference from `loadManifestFromDir`**: a layout's filename varies (`radial.json`, `linear-top.json`, ...), so this function takes the full file path, not a directory — `loadLayoutFromDir(dir, name)` reads `path.join(dir, name + '.json')`.
- Consumes: nothing from other tasks.

- [ ] **Step 1: Write the failing tests**

```js
const { validateLayout, loadLayoutFromDir } = require('../lib/subagent-layout-file');

describe('validateLayout', () => {
  const valid = () => ({ name: 'test', slots: [
    { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } },
  ] });

  test('a minimal valid layout has no errors', () => {
    expect(validateLayout(valid())).toEqual([]);
  });

  test('empty slots array is invalid', () => {
    expect(validateLayout({ name: 'test', slots: [] }).length).toBeGreaterThan(0);
  });

  test('relativeTo out of range is invalid', () => {
    const layout = valid();
    layout.slots.push({ relativeTo: 5, offset: { stepCount: 1, angleDeg: 0, zIndex: 1 } });
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('relativeTo equal to own index is invalid', () => {
    const layout = { name: 'test', slots: [
      { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } },
      { relativeTo: 1, offset: { stepCount: 1, angleDeg: 0, zIndex: 0 } },
    ] };
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('stepCount of 0 is invalid', () => {
    const layout = valid();
    layout.slots[0].offset.stepCount = 0;
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('no slot referencing main (-1) is invalid', () => {
    const layout = { name: 'test', slots: [
      { relativeTo: 1, offset: { stepCount: 1, angleDeg: 0, zIndex: 1 } },
      { relativeTo: 0, offset: { stepCount: 1, angleDeg: 0, zIndex: 0 } },
    ] };
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('a two-slot cycle (not through main) is invalid', () => {
    const layout = { name: 'test', slots: [
      { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } },
      { relativeTo: 2, offset: { stepCount: 1, angleDeg: 0, zIndex: 0 } },
      { relativeTo: 1, offset: { stepCount: 1, angleDeg: 0, zIndex: 0 } },
    ] };
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('a slot resolving to z=0 relative to main is invalid', () => {
    const layout = valid();
    layout.slots[0].offset.zIndex = 0;
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('a chained slot with zIndex 0 inheriting a nonzero z is valid', () => {
    const layout = { name: 'test', slots: [
      { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } },
      { relativeTo: 0, offset: { stepCount: 1, angleDeg: 180, zIndex: 0 } },
    ] };
    expect(validateLayout(layout)).toEqual([]);
  });
});

describe('loadLayoutFromDir', () => {
  test('returns null for a missing file', () => {
    expect(loadLayoutFromDir('/tmp/definitely-not-a-real-dir-xyz', 'nope')).toBeNull();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- tests/subagent-layout-file.test.js`
Expected: FAIL with "Cannot find module '../lib/subagent-layout-file'"

- [ ] **Step 3: Implement**

Implement a shared internal helper that walks a slot's `relativeTo` chain to `-1`, accumulating `zIndex` and tracking visited indices to catch a cycle in the same pass — used for both rule 5 (cycle/disconnection) and rule 6 (resolved z ≠ 0). `validateLayout` runs all six rules from the design doc (non-empty `slots`; `relativeTo` in range and not self; `stepCount > 0`; at least one `relativeTo === -1`; every chain reaches `-1` with no cycle; every resolved z ≠ 0), collecting one message per failure. `loadLayoutFromDir(dir, name)` mirrors `loadManifestFromDir`'s `fs.readFileSync`/`JSON.parse`/validate/throw-or-return structure exactly.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- tests/subagent-layout-file.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add lib/subagent-layout-file.js tests/subagent-layout-file.test.js
git commit -m "feat: add sub-agent layout file loading and validation"
```

---

### Task 5: Placement resolution engine (`lib/subagent-layout-engine.js`)

**Files:**
- Create: `lib/subagent-layout-engine.js`
- Test: `tests/subagent-layout-engine.test.js`

**Interfaces:**
- Produces: `resolveSlotPositions(layout: {slots: Array}, { mainBounds: {x,y,width,height}, subSize: {width,height} }): Array<{topLeftX: number, topLeftY: number, z: number}>` — one entry per slot, **same order as `layout.slots`** (callers zip this against their own ranked key list by index), regardless of the internal resolution order.
- Consumes: a pre-validated `layout` (per Task 4) — does not re-validate.

- [ ] **Step 1: Write the failing tests**

```js
const { resolveSlotPositions } = require('../lib/subagent-layout-engine');

const mainBounds = { x: 100, y: 100, width: 200, height: 200 }; // mainRadius = 100
const subSize = { width: 100, height: 100 }; // subRadius = 50

test('a single slot touching main at angle 90 lands directly right of main, centered vertically', () => {
  const layout = { slots: [{ relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } }] };
  const [p] = resolveSlotPositions(layout, { mainBounds, subSize });
  // mainCenter = (200,200); radius = mainRadius+subRadius = 150; center = (350, 200); topLeft = center - 50
  expect(p.topLeftX).toBeCloseTo(300, 5);
  expect(p.topLeftY).toBeCloseTo(150, 5);
  expect(p.z).toBe(1);
});

test('stepCount 2 adds one full sub-diameter of distance beyond touching', () => {
  const layout = { slots: [{ relativeTo: -1, offset: { stepCount: 2, angleDeg: 90, zIndex: 1 } }] };
  const [p] = resolveSlotPositions(layout, { mainBounds, subSize });
  // radius = 150 + (2-1)*2*50 = 250; center = (450,200); topLeft = (400,150)
  expect(p.topLeftX).toBeCloseTo(400, 5);
  expect(p.topLeftY).toBeCloseTo(150, 5);
});

test('a slot chained off another slot resolves relative to that slot’s own position', () => {
  const layout = { slots: [
    { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } },   // slot 0: directly right of main, touching
    { relativeTo: 0,  offset: { stepCount: 1, angleDeg: 180, zIndex: 0 } }, // slot 1: one diameter below slot 0
  ] };
  const positions = resolveSlotPositions(layout, { mainBounds, subSize });
  // slot 0 center = (350, 200); slot 1 touching distance = subRadius+subRadius = 100; center = (350, 300); topLeft = (300, 250)
  expect(positions[1].topLeftX).toBeCloseTo(300, 5);
  expect(positions[1].topLeftY).toBeCloseTo(250, 5);
  expect(positions[1].z).toBe(1); // inherited unchanged (offset.zIndex: 0) from slot 0's z of 1
});

test('resolution order does not depend on array order — a slot can reference a later index', () => {
  const layout = { slots: [
    { relativeTo: 1, offset: { stepCount: 1, angleDeg: 180, zIndex: 0 } }, // slot 0 depends on slot 1
    { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } }, // slot 1 depends on main
  ] };
  const positions = resolveSlotPositions(layout, { mainBounds, subSize });
  expect(positions[0].topLeftX).toBeCloseTo(300, 5); // same as slot 1's position, offset below it
  expect(positions[1].topLeftX).toBeCloseTo(300, 5);
});

test('a 6-slot radial layout produces 6 positions, all equidistant from main center', () => {
  const angles = [90, 30, 330, 270, 210, 150];
  const layout = { slots: angles.map(a => ({ relativeTo: -1, offset: { stepCount: 1, angleDeg: a, zIndex: 1 } })) };
  const positions = resolveSlotPositions(layout, { mainBounds, subSize });
  expect(positions).toHaveLength(6);
  const dist = (p) => Math.hypot((p.topLeftX + 50) - 200, (p.topLeftY + 50) - 200);
  const distances = positions.map(dist);
  distances.forEach(d => expect(d).toBeCloseTo(distances[0], 4));
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- tests/subagent-layout-engine.test.js`
Expected: FAIL with "Cannot find module '../lib/subagent-layout-engine'"

- [ ] **Step 3: Implement**

Memoized recursion exactly as specified in the design doc: `resolve(i)` returns `{center: mainCenter, z: 0}` for `i === -1`; otherwise resolves `slots[i].relativeTo` first (recursively — this is what makes array order irrelevant), computes this slot's center via `touchingDistance = (relativeTo === -1 ? mainRadius : subRadius) + subRadius`, `radius_px = touchingDistance + (stepCount-1)*2*subRadius`, `center = parent.center + radius_px * (sin(angleRad), -cos(angleRad))`, and `z = parent.z + offset.zIndex`; caches by index. After resolving every slot, map each to `{topLeftX: center.x - subSize.width/2, topLeftY: center.y - subSize.height/2, z}`, returned in `layout.slots`' original order (a separate pass from the resolution order).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- tests/subagent-layout-engine.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add lib/subagent-layout-engine.js tests/subagent-layout-engine.test.js
git commit -m "feat: add chain-relative polar resolution engine for sub-agent layouts"
```

---

### Task 6: Bundled layout files

**Files:**
- Create: `renderer/subagent-layouts/radial.json`
- Create: `renderer/subagent-layouts/linear-right.json`
- Create: `renderer/subagent-layouts/linear-left.json`
- Create: `renderer/subagent-layouts/linear-top.json`
- Create: `renderer/subagent-layouts/linear-bottom.json`

**Interfaces:**
- Consumes: Task 4's `validateLayout` (each file must pass it — verified manually, see Step 2).

- [ ] **Step 1: Write the five files**

`radial.json` — 6 slots, all `relativeTo: -1`, the clock-table angles, all `zIndex: 1`:
```json
{
  "name": "radial",
  "slots": [
    { "relativeTo": -1, "offset": { "stepCount": 1, "angleDeg": 90,  "zIndex": 1 } },
    { "relativeTo": -1, "offset": { "stepCount": 1, "angleDeg": 30,  "zIndex": 1 } },
    { "relativeTo": -1, "offset": { "stepCount": 1, "angleDeg": 330, "zIndex": 1 } },
    { "relativeTo": -1, "offset": { "stepCount": 1, "angleDeg": 270, "zIndex": 1 } },
    { "relativeTo": -1, "offset": { "stepCount": 1, "angleDeg": 210, "zIndex": 1 } },
    { "relativeTo": -1, "offset": { "stepCount": 1, "angleDeg": 150, "zIndex": 1 } }
  ]
}
```

`linear-right.json` — slot 0 touches main's right edge; slots 1/2 chain vertically off slot 0 (no corner trig needed — each chained step is a plain cardinal direction relative to its neighbor):
```json
{
  "name": "linear-right",
  "slots": [
    { "relativeTo": -1, "offset": { "stepCount": 1, "angleDeg": 90,  "zIndex": 1 } },
    { "relativeTo": 0,  "offset": { "stepCount": 1, "angleDeg": 180, "zIndex": 0 } },
    { "relativeTo": 0,  "offset": { "stepCount": 1, "angleDeg": 0,   "zIndex": 0 } }
  ]
}
```

`linear-left.json` — same, slot 0 at `angleDeg: 270` instead of `90`:
```json
{
  "name": "linear-left",
  "slots": [
    { "relativeTo": -1, "offset": { "stepCount": 1, "angleDeg": 270, "zIndex": 1 } },
    { "relativeTo": 0,  "offset": { "stepCount": 1, "angleDeg": 180, "zIndex": 0 } },
    { "relativeTo": 0,  "offset": { "stepCount": 1, "angleDeg": 0,   "zIndex": 0 } }
  ]
}
```

`linear-top.json` — slot 0 touches main's top edge (`angleDeg: 0`); slots 1/2 chain horizontally off slot 0:
```json
{
  "name": "linear-top",
  "slots": [
    { "relativeTo": -1, "offset": { "stepCount": 1, "angleDeg": 0,   "zIndex": 1 } },
    { "relativeTo": 0,  "offset": { "stepCount": 1, "angleDeg": 270, "zIndex": 0 } },
    { "relativeTo": 0,  "offset": { "stepCount": 1, "angleDeg": 90,  "zIndex": 0 } }
  ]
}
```

`linear-bottom.json` — same, slot 0 at `angleDeg: 180`:
```json
{
  "name": "linear-bottom",
  "slots": [
    { "relativeTo": -1, "offset": { "stepCount": 1, "angleDeg": 180, "zIndex": 1 } },
    { "relativeTo": 0,  "offset": { "stepCount": 1, "angleDeg": 270, "zIndex": 0 } },
    { "relativeTo": 0,  "offset": { "stepCount": 1, "angleDeg": 90,  "zIndex": 0 } }
  ]
}
```

- [ ] **Step 2: Verify each file validates**

Run: `node -e "const {validateLayout} = require('./lib/subagent-layout-file'); for (const f of ['radial','linear-right','linear-left','linear-top','linear-bottom']) { const l = require('./renderer/subagent-layouts/'+f+'.json'); const errs = validateLayout(l); console.log(f, errs.length === 0 ? 'OK' : errs); }"`
Expected: `OK` for all five.

- [ ] **Step 3: Commit**

```bash
git add renderer/subagent-layouts/
git commit -m "feat: add bundled radial and linear-* sub-agent layouts"
```

---

### Task 7: CLI commands

**Files:**
- Create: `lib/cli/subagent-layout.js`
- Modify: `lib/cli/settings.js`
- Modify: `bin/peon-pet.js` (register the new command module, following however `registerPacksCommand`/`registerSettingsCommands` are already wired in)

**Interfaces:**
- Consumes: `getBundledSubagentLayoutsDir`/`getCustomSubagentLayoutsDir` (Task 3), `loadLayoutFromDir` (Task 4).
- Produces: `registerSubagentLayoutCommand(program)`, exported alongside a `listBundledSubagentLayoutNames`/`listCustomSubagentLayoutNames` pair mirroring `lib/cli/packs.js`'s exports (for any future test coverage, same convention as `tests/cli-packs.test.js`).

- [ ] **Step 1: Register the new command module in `bin/peon-pet.js`**

Add `const { registerSubagentLayoutCommand } = require('../lib/cli/subagent-layout');` alongside the existing `require`s, and `registerSubagentLayoutCommand(program);` alongside the existing `register*Command(program)` calls — same flat pattern `registerPacksCommand`/`registerSettingsCommands`/`registerStatusCommand`/`registerServiceCommands` already use.

- [ ] **Step 2: Implement `lib/cli/subagent-layout.js`**

Mirror `lib/cli/packs.js` structure precisely:
```js
'use strict';
const fs = require('fs');
const path = require('path');
const { ConfigManager } = require('../config-manager');
const { getBundledSubagentLayoutsDir, getCustomSubagentLayoutsDir } = require('../paths');
const { loadLayoutFromDir } = require('../subagent-layout-file');
const cfgMgr = new ConfigManager();

function listBundledSubagentLayoutNames() { /* readdirSync getBundledSubagentLayoutsDir(), filter *.json, strip extension, sort — mirrors listBundledPackNames but for files, not subdirectories */ }
function listCustomSubagentLayoutNames() { /* same shape against getCustomSubagentLayoutsDir() */ }

function registerSubagentLayoutCommand(program) {
  const cmd = program.command('subagent-layout').description('Manage sub-agent window layouts');
  cmd.command('list').description('List available sub-agent layouts').action(() => { /* same * -prefix-for-active pattern as packs list */ });
  cmd.command('use <name>').description('Set the active sub-agent layout').action((name) => {
    /* try loadLayoutFromDir(customDir, name) then loadLayoutFromDir(bundledDir, name); on neither resolving, error listing bundled names and exit 1; else cfgMgr.saveAppConfig({ subAgentLayout: name }) */
  });
}

module.exports = { registerSubagentLayoutCommand, listBundledSubagentLayoutNames, listCustomSubagentLayoutNames };
```

- [ ] **Step 3: Add `subagent-scale`/`subagent-limit` to `lib/cli/settings.js`**

Following the existing `scale [value]`/`corner-radius [pixels]` get-if-no-arg/validate-if-arg pattern:
```js
program
  .command('subagent-scale [value]')
  .description('Get or set the sub-agent window scale (independent of the main scale)')
  .action((value) => {
    if (value === undefined) { console.log(String(cfgMgr.getAppConfig().subAgentWindowScale)); return; }
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) { process.stderr.write(`[peon-pet] Invalid subagent-scale "${value}" — must be a positive number.\n`); process.exit(1); }
    cfgMgr.saveAppConfig({ subAgentWindowScale: n });
    console.log(`Sub-agent scale set to ${n}.`);
  });

program
  .command('subagent-limit [value]')
  .description('Get or set the max number of visible sub-agents (0 disables them; unset = layout’s own slot count)')
  .action((value) => {
    if (value === undefined) {
      const lim = cfgMgr.getAppConfig().subAgentLimit;
      console.log(lim === null ? 'unlimited' : String(lim));
      return;
    }
    if (value === 'unlimited') { cfgMgr.saveAppConfig({ subAgentLimit: null }); console.log('Sub-agent limit set to unlimited.'); return; }
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) { process.stderr.write(`[peon-pet] Invalid subagent-limit "${value}" — must be a non-negative integer or "unlimited".\n`); process.exit(1); }
    cfgMgr.saveAppConfig({ subAgentLimit: n });
    console.log(`Sub-agent limit set to ${n}.`);
  });
```

- [ ] **Step 4: Manual verification**

```
node bin/peon-pet.js subagent-layout list
node bin/peon-pet.js subagent-layout use linear-top
node bin/peon-pet.js subagent-layout use bogus        # expect error, exit non-zero
node bin/peon-pet.js subagent-scale 0.3
node bin/peon-pet.js subagent-limit 2
node bin/peon-pet.js subagent-limit unlimited
node bin/peon-pet.js subagent-limit -1                # expect error, exit non-zero
```

- [ ] **Step 5: Commit**

```bash
git add lib/cli/subagent-layout.js lib/cli/settings.js bin/peon-pet.js
git commit -m "feat: add subagent-layout/subagent-scale/subagent-limit CLI commands"
```

---

### Task 8: Wire it into `main.js`

**Files:**
- Modify: `main.js`

**Interfaces:**
- Consumes: everything from Tasks 1-4 (ranking, despawn-fixed watcher, config fields, layout loading) and Task 5 (`resolveSlotPositions`).

- [ ] **Step 1: Imports and roster state**

Add:
```js
const { rankSubagents, reconcileSubagentWindows } = require('./lib/subagent-ranking');
const { resolveSlotPositions } = require('./lib/subagent-layout-engine');
const { loadLayoutFromDir } = require('./lib/subagent-layout-file');
const { getBundledSubagentLayoutsDir, getCustomSubagentLayoutsDir } = require('./lib/paths');
```
Delete `const subAgentCreatedAt = new Map();`, `const MAX_SUB_AGENT_WINDOWS = 5;`, `const SUB_AGENT_BASE_Y_OFFSET = 170;` and every reference to them (confirmed write-only/dead for `subAgentCreatedAt`; superseded per Global Constraints for the other two). Add `const knownSubagents = new Map(); // parentToolId → { lastActivity: number }` and `let activeSubagentLayout = null; // loaded layout object, set by loadActiveSubagentLayout()`.

- [ ] **Step 2: `loadActiveSubagentLayout()`**

```js
function loadActiveSubagentLayout() {
  const { subAgentLayout } = cfgMgr.getAppConfig();
  const customDir = getCustomSubagentLayoutsDir();
  const bundledDir = getBundledSubagentLayoutsDir();
  for (const dir of [customDir, bundledDir]) {
    try {
      const layout = loadLayoutFromDir(dir, subAgentLayout);
      if (layout) { activeSubagentLayout = layout; return; }
    } catch (err) {
      console.warn(`[peon-pet] Ignoring invalid sub-agent layout at ${dir}/${subAgentLayout}.json: ${err.message}`);
    }
  }
  console.warn(`[peon-pet] Sub-agent layout "${subAgentLayout}" not found; falling back to "radial".`);
  activeSubagentLayout = loadLayoutFromDir(bundledDir, 'radial');
}
```
Call once at startup (alongside `reloadPack`) and again inside `applyConfigHotReload()` (so switching `subAgentLayout` live takes effect).

- [ ] **Step 3: Roster functions**

```js
function effectiveSubagentCap() {
  const { subAgentLimit } = cfgMgr.getAppConfig();
  const layoutSlots = activeSubagentLayout.slots.length;
  return subAgentLimit === null ? layoutSlots : Math.min(layoutSlots, subAgentLimit);
}

function touchSubagentActivity(parentToolId) {
  if (effectiveSubagentCap() === 0) return; // short circuit — see Review Focus
  knownSubagents.set(parentToolId, { lastActivity: Date.now() });
  reconcileSubagentRoster();
}

function removeKnownSubagent(parentToolId) {
  knownSubagents.delete(parentToolId);
  destroySubAgentWindow(parentToolId);
  reconcileSubagentRoster();
}

function reconcileSubagentRoster() {
  const maxSlots = effectiveSubagentCap();
  const entries = [...knownSubagents.entries()].map(([key, v]) => ({ key, lastActivity: v.lastActivity }));
  const ranked = rankSubagents(entries, maxSlots);
  const { toCreate, toDestroy } = reconcileSubagentWindows([...subAgentWindows.keys()], ranked);
  for (const key of toDestroy) destroySubAgentWindow(key);
  for (const key of toCreate) createSubAgentWindow(key);
  repositionSubAgentWindows();
}
```

- [ ] **Step 4: Replace the `'subagent-event'` listener**

```js
pollingWatcher.on('subagent-event', ({ parentToolId, event }) => {
  if (event === 'SubagentStart' || event === 'SubagentActivity') touchSubagentActivity(parentToolId);
  if (event === 'SubagentStop') removeKnownSubagent(parentToolId);
});
```

- [ ] **Step 5: Remove `createSubAgentWindow`'s capacity guard**

Delete `if (subAgentWindows.size >= MAX_SUB_AGENT_WINDOWS) return;` — `reconcileSubagentRoster`'s `toCreate` list is now the sole authority on who gets a window.

- [ ] **Step 6: Rewrite `repositionSubAgentWindows()`**

```js
function repositionSubAgentWindows() {
  const cfg = cfgMgr.getAppConfig();
  const mainBounds = win.getBounds();
  const sleepingVariant = resolvedPack.categories.sleeping[0];
  const subSize = windowSizeForVariant(sleepingVariant, true);
  const entries = [...knownSubagents.entries()].map(([key, v]) => ({ key, lastActivity: v.lastActivity }));
  const ranked = rankSubagents(entries, effectiveSubagentCap()).filter((key) => subAgentWindows.has(key));
  // Resolve the layout's full slot list every time, not just ranked.length of it — cheap at these
  // slot counts, and avoids ever having to reason about whether truncating the array could orphan a
  // slot whose relativeTo chain depends on an index beyond the cut point.
  const positions = resolveSlotPositions(activeSubagentLayout, { mainBounds, subSize });
  ranked.forEach((sessionId, i) => {
    const subWin = subAgentWindows.get(sessionId);
    if (subWin && !subWin.isDestroyed()) {
      wm.updateState(sessionId, { x: Math.round(positions[i].topLeftX), y: Math.round(positions[i].topLeftY) });
    }
  });
  applySubagentZOrder(ranked, positions);
}
```

Note `positions` is indexed by the full `activeSubagentLayout.slots` array, while `ranked` (used both in the `forEach` above and passed into `applySubagentZOrder` below) only ever has length `≤ effectiveSubagentCap() ≤ activeSubagentLayout.slots.length` — so `positions[i]` for `i < ranked.length` is always a valid, correctly-corresponding entry; slot `i` is assumed to host rank `i`.

- [ ] **Step 7: `applySubagentZOrder`**

```js
function applySubagentZOrder(rankedKeys, positions) {
  const entries = [{ win, z: 0 }, ...rankedKeys.map((key, i) => ({ win: subAgentWindows.get(key), z: positions[i].z }))]
    .filter(e => e.win && !e.win.isDestroyed());
  entries.sort((a, b) => a.z - b.z);
  for (let i = 1; i < entries.length; i++) entries[i].win.moveAbove(entries[i - 1].win.getMediaSourceId());
}
```

- [ ] **Step 8: Reposition on main-window move *and* resize**

Near `createWindow()`'s window creation: `win.on('move', repositionSubAgentWindows); win.on('resize', repositionSubAgentWindows);`

- [ ] **Step 9: Manual verification**

Run `npm run dev -- --spawn-test` with the default `radial` layout: 3 dummy sub-agents appear at 3/1/11 o'clock. Switch with `peon-pet subagent-layout use linear-right`: a vertical line appears to main's right. `peon-pet subagent-limit 1`: only 1 of the 3 dummies gets a window. `peon-pet subagent-limit 0`: none do. `peon-pet subagent-limit unlimited`: back to normal. Drag the main window and resize it (`peon-pet scale 2`): sub-agents track both.

- [ ] **Step 10: Run the full test suite**

Run: `npm test`
Expected: PASS

- [ ] **Step 11: Commit**

```bash
git add main.js
git commit -m "feat: wire chain-relative polar layout engine and roster reconciliation into main.js"
```

---

### Task 9: Manual QA checklist entries

**Files:**
- Modify: `docs/superpowers/plans/2026-10-01-renderer-rewrite-feature-test-plan.md`

- [ ] **Step 1: Add under Section 6**

```markdown
- [ ] **6.6 — Radial layout (default) follows main window on move and resize**
  `npm run dev -- --spawn-test`. Confirm 3 sub-agent windows appear at the 3/1/11 o'clock positions around the main pet. Drag the main window — confirm they track it. `peon-pet scale 2` while visible — confirm they stay correctly spaced at the new size.
- [ ] **6.7 — Switching layouts repositions live**
  While sub-agents are visible, run `peon-pet subagent-layout use linear-right`. Expected: within about a second (same hot-reload debounce as other config changes), they rearrange into a vertical line to the right of main.
- [ ] **6.8 — `subagent-limit` caps below the layout's own slot count**
  With `radial` active (6 slots) and 3+ dummy/real sub-agents running, `peon-pet subagent-limit 1` — expect only 1 visible. `peon-pet subagent-limit 0` — expect none visible, even with active sub-agents running. `peon-pet subagent-limit unlimited` — expect normal behavior restored.
- [ ] **6.9 — Independent scale confirmation**
  `peon-pet subagent-scale 0.3` then `peon-pet scale 2` (in either order). Expected: sub-agent windows are smaller relative to the (now large) main pet, not simply half its size — confirms the two scales are independent, not coupled.
- [ ] **6.10 — A 4th concurrent sub-agent demotes the least-recently-active one**
  Spawn 4+ real or dummy sub-agents in quick succession. Expected: only up to the effective cap are ever shown; the oldest-activity one is destroyed (not left behind) when a new one arrives; it reappears if it becomes most-recently-active again before despawning for real.
- [ ] **6.11 — A real foreground subagent's own completion stops only that one**
  With two real concurrent Task-tool subagents (at least one foreground), confirm one finishing doesn't despawn the other — the bug the old blanket `turn_duration` clear caused.
```

- [ ] **Step 2: Commit**

```bash
git add docs/superpowers/plans/2026-10-01-renderer-rewrite-feature-test-plan.md
git commit -m "docs: add manual QA steps for the chain-relative sub-agent layout engine"
```
