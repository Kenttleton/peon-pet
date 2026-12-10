# Session Timing Config Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the session hot/warm/cold phase durations (currently hardcoded in `main.js`) configurable via the existing CLI/config pattern, each independently settable in whole seconds, defaulting to today's values, live-reloadable without restart.

**Architecture:** Three new config fields (`hotSeconds`/`warmSeconds`/`coldSeconds`) flow through the existing `ConfigManager`/`lib/cli/settings.js` get-or-set pattern. A new pure function, `resolveSessionTimingMs`, converts those three phase durations into the cumulative age cutoffs `main.js` already needs (`hotMs`, `warmMs`, `pruneMs`) — `lib/session-tracker.js`'s `buildSessionStates` is unchanged, since it already treats its threshold arguments as cumulative cutoffs.

**Tech Stack:** Node.js, Jest (`node --experimental-vm-modules jest`), Commander (via `lib/cli/settings.js`).

**Spec:** `docs/superpowers/specs/2026-12-10-session-timing-dock-menu-devtools-design.md` (§1 "Session timing" and its "The design, as decided → 1. Session timing" section)

## Global Constraints

- Each of `hotSeconds`/`warmSeconds`/`coldSeconds` must be a positive integer (`Number.isInteger(n) && n > 0`); values of 0 or below, or non-integers, are rejected with a CLI error and the process exits non-zero (matching `scale`/`corner-radius`/`subagent-limit`'s existing error style in `lib/cli/settings.js`).
- Defaults: `hotSeconds: 30`, `warmSeconds: 120`, `coldSeconds: 120` — exactly today's hardcoded `HOT_MS`/`WARM_MS`/`COLD_MS` values, converted to seconds.
- Each value is an independent **phase duration**, not a cumulative cutoff: hot lasts `hotSeconds`, then warm lasts a further `warmSeconds`, then cold lasts a further `coldSeconds` before the session is pruned. Total age-to-prune is `hotSeconds + warmSeconds + coldSeconds`.
- No restart required — a config change takes effect through the existing `applyConfigHotReload()` mechanism already used for `scale`/`border`/etc.

## Review Focus

- **Fractional or zero input** (`hot-seconds 0`, `hot-seconds 1.5`) — must be rejected with a clear error, not silently coerced or accepted as `NaN`/`0`-length phases.
- **Config file has no timing keys at all** (fresh install / pre-existing config written before this change) — `getAppConfig()` must fall back to the 30/120/120 defaults, not `undefined`/`NaN` cutoffs that would make every session instantly cold.
- **A config hot-reload mid-session** — an in-flight session's hot/warm/cold classification must reflect the *new* cutoffs on the very next heartbeat tick, not require an app restart.
- **`resolveSessionTimingMs` given a raw (undefaulted) config object** (e.g. `cfgMgr.getRaw()`, which omits unset keys entirely rather than null) — must still default correctly per-field, independently (e.g. `hotSeconds` set but `warmSeconds`/`coldSeconds` unset).
- **Cumulative math correctness** — `warmMs` must equal `hotMs + warmSeconds*1000`, not `warmSeconds*1000` alone (the exact bug the original hardcoded-cutoff approach had), and `pruneMs` must equal `warmMs + coldSeconds*1000`.

---

## Task 1: `resolveSessionTimingMs` pure function

**Files:**
- Modify: `lib/session-tracker.js`
- Test: `tests/session-tracker.test.js`

**Interfaces:**
- Produces: `resolveSessionTimingMs(cfg: { hotSeconds?: number, warmSeconds?: number, coldSeconds?: number }) => { hotMs: number, warmMs: number, pruneMs: number }`, exported alongside `buildSessionStates`. `warmMs` and `pruneMs` are cumulative cutoffs (ages from last activity), matching the two threshold parameters `buildSessionStates(entries, now, hotMs, warmMs, maxCount)` already expects.

- [ ] **Step 1: Write the failing tests**

```js
describe('resolveSessionTimingMs', () => {
  test('defaults to 30/120/120 seconds when cfg has no timing keys', () => {
    const t = resolveSessionTimingMs({});
    expect(t.hotMs).toBe(30 * 1000);
    expect(t.warmMs).toBe((30 + 120) * 1000);
    expect(t.pruneMs).toBe((30 + 120 + 120) * 1000);
  });

  test('uses cfg values when all three are set', () => {
    const t = resolveSessionTimingMs({ hotSeconds: 10, warmSeconds: 20, coldSeconds: 30 });
    expect(t.hotMs).toBe(10 * 1000);
    expect(t.warmMs).toBe(30 * 1000);
    expect(t.pruneMs).toBe(60 * 1000);
  });

  test('defaults only the unset fields when cfg partially sets timing keys', () => {
    const t = resolveSessionTimingMs({ hotSeconds: 5 });
    expect(t.hotMs).toBe(5 * 1000);
    expect(t.warmMs).toBe((5 + 120) * 1000);
    expect(t.pruneMs).toBe((5 + 120 + 120) * 1000);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- session-tracker`
Expected: FAIL with "resolveSessionTimingMs is not a function" (or similar — not yet exported)

- [ ] **Step 3: Implement `resolveSessionTimingMs` in `lib/session-tracker.js`**

Pure function, no I/O. Default each of `hotSeconds`/`warmSeconds`/`coldSeconds` independently via `?? 30`/`?? 120`/`?? 120`, then compute `hotMs = hotSeconds * 1000`, `warmMs = hotMs + warmSeconds * 1000`, `pruneMs = warmMs + coldSeconds * 1000`. Add to the existing `module.exports` alongside `buildSessionStates`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- session-tracker`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add lib/session-tracker.js tests/session-tracker.test.js
git commit -m "feat: add resolveSessionTimingMs for configurable hot/warm/cold durations"
```

---

## Task 2: Config fields

**Files:**
- Modify: `lib/config-manager.js`
- Test: `tests/config-manager.test.js`

**Interfaces:**
- Consumes: none new.
- Produces: `ConfigManager#getAppConfig()` now includes `hotSeconds` (default `30`), `warmSeconds` (default `120`), `coldSeconds` (default `120`) — consumed by Task 4.

- [ ] **Step 1: Write the failing tests**

Add to the existing `describe('getAppConfig', ...)` block in `tests/config-manager.test.js`:

```js
test('getAppConfig defaults hotSeconds/warmSeconds/coldSeconds to 30/120/120', () => {
  const app = new ConfigManager().getAppConfig();
  expect(app.hotSeconds).toBe(30);
  expect(app.warmSeconds).toBe(120);
  expect(app.coldSeconds).toBe(120);
});

test('getAppConfig persists set hotSeconds/warmSeconds/coldSeconds', () => {
  fs.writeFileSync(TEST_CFG_PATH, JSON.stringify({ hotSeconds: 5, warmSeconds: 10, coldSeconds: 15 }));
  const app = new ConfigManager().getAppConfig();
  expect(app.hotSeconds).toBe(5);
  expect(app.warmSeconds).toBe(10);
  expect(app.coldSeconds).toBe(15);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- config-manager`
Expected: FAIL — `app.hotSeconds` etc. are `undefined`

- [ ] **Step 3: Implement in `lib/config-manager.js`**

Add to `getAppConfig()`'s returned object, same `??`-default style as the existing fields:

```js
hotSeconds:  raw.hotSeconds  ?? 30,
warmSeconds: raw.warmSeconds ?? 120,
coldSeconds: raw.coldSeconds ?? 120,
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- config-manager`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add lib/config-manager.js tests/config-manager.test.js
git commit -m "feat: add hotSeconds/warmSeconds/coldSeconds to app config"
```

---

## Task 3: CLI commands

**Files:**
- Modify: `lib/cli/settings.js`

**Interfaces:**
- Consumes: `ConfigManager#getAppConfig()`/`#saveAppConfig()` (Task 2).
- Produces: three new `peon-pet` subcommands — `hot-seconds [value]`, `warm-seconds [value]`, `cold-seconds [value]`.

No existing test file in this codebase unit-tests `registerSettingsCommands`'s individual Commander actions directly (`tests/cli-settings.test.js` only tests the exported `packHasBorderAsset` helper) — these three commands are thin validate-then-`saveAppConfig` wrappers with no branching logic of their own, matching `subagent-limit`/`corner-radius`, which follow the same unestablished-by-unit-test precedent. Verification here is manual, consistent with that project convention.

- [ ] **Step 1: Implement the three commands in `lib/cli/settings.js`**

Add after the existing `subagent-limit` command, one per setting, each following that command's exact shape (no-arg prints current value via `cfgMgr.getAppConfig()`, arg validates with `Number.isInteger(n) && n > 0` and writes via `cfgMgr.saveAppConfig({...})`, printing a confirmation line on success and a `[peon-pet] Invalid ...` message + `process.exit(1)` on failure):

```js
program
  .command('hot-seconds [value]')
  .description('Get or set how many seconds a session stays "hot" (positive integer)')
  .action((value) => { /* ... */ });

program
  .command('warm-seconds [value]')
  .description('Get or set how many seconds a session stays "warm" after going hot (positive integer)')
  .action((value) => { /* ... */ });

program
  .command('cold-seconds [value]')
  .description('Get or set how many seconds a session stays "cold" before being pruned (positive integer)')
  .action((value) => { /* ... */ });
```

- [ ] **Step 2: Manually verify each command**

Run, from the repo root:
```bash
node bin/peon-pet.js hot-seconds
node bin/peon-pet.js hot-seconds 45
node bin/peon-pet.js hot-seconds
node bin/peon-pet.js hot-seconds 0
node bin/peon-pet.js hot-seconds 1.5
```
Expected: first call prints `30 (default)` (or equivalent default-indicating output matching the project's existing style, e.g. `corner-radius`'s `0 (default)`); second call prints a confirmation; third call prints `45`; fourth and fifth calls print a `[peon-pet] Invalid ...` error and exit non-zero. Repeat for `warm-seconds` and `cold-seconds`.

- [ ] **Step 3: Commit**

```bash
git add lib/cli/settings.js
git commit -m "feat: add hot-seconds/warm-seconds/cold-seconds CLI commands"
```

---

## Task 4: Wire timing into `main.js`

**Files:**
- Modify: `main.js:316-319` (remove hardcoded consts), `main.js` startup block (~line 1084, after `borderEnabled = resolveBorderEnabled(raw);`), `main.js`'s `applyConfigHotReload()` (~line 782), `main.js:555` (`buildSessionStates` call), `main.js:662` (`tracker.prune` call)

**Interfaces:**
- Consumes: `resolveSessionTimingMs` (Task 1), `cfgMgr.getRaw()` (already in use at both call sites).
- Produces: module-level `let hotMs, warmMs, pruneMs;`, read by the rest of `main.js`.

No test file covers `main.js` itself (it's the Electron entry point — confirmed no `main.test.js` exists); verification here is manual, consistent with the rest of this file's existing untested integration code (`buildDockMenu`, `snapToCorner`, etc.).

- [ ] **Step 1: Replace the hardcoded constants**

Delete `main.js:316-319`:
```js
const HOT_MS  = 30 * 1000;
const WARM_MS = 2 * 60 * 1000;
const COLD_MS = 2 * 60 * 1000;
const SESSION_PRUNE_MS = WARM_MS + COLD_MS;
```
Replace with:
```js
let hotMs, warmMs, pruneMs;
```

- [ ] **Step 2: Resolve timing at startup**

In the `app.whenReady().then(...)` block, immediately after `borderEnabled = resolveBorderEnabled(raw);`:
```js
({ hotMs, warmMs, pruneMs } = resolveSessionTimingMs(raw));
```
Add `resolveSessionTimingMs` to the existing `require('./lib/session-tracker')` destructure at the top of `main.js`.

- [ ] **Step 3: Re-resolve timing on hot-reload**

In `applyConfigHotReload()`, immediately after `const cfg = cfgMgr.getRaw();`:
```js
({ hotMs, warmMs, pruneMs } = resolveSessionTimingMs(cfg));
```

- [ ] **Step 4: Update the two consumption sites**

`main.js:555`: `buildSessionStates(tracker.entries(), now, HOT_MS, WARM_MS, 10)` → `buildSessionStates(tracker.entries(), now, hotMs, warmMs, 10)`.

`main.js:662`: `tracker.prune(now - SESSION_PRUNE_MS);` → `tracker.prune(now - pruneMs);`.

- [ ] **Step 5: Manually verify**

```bash
npm run dev
node bin/peon-pet.js hot-seconds 5
```
Expected: within ~5s of the next session heartbeat, a session's dot visibly transitions out of "hot" sooner than the previous 30s default, with no restart needed. Run `npm test` and confirm the full suite still passes (no regressions from the constant removal).

- [ ] **Step 6: Commit**

```bash
git add main.js
git commit -m "feat: resolve hot/warm/cold cutoffs from config instead of hardcoded constants"
```
