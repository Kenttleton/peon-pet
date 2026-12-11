# Agent-Agnostic Activity Detection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Split today's Claude-Code-hardcoded `lib/jsonl-watcher.js` into fully generic, agent-blind "how" producers (a filesystem watcher, a hook listener) and one `ClaudeCodeAdapter` module that owns *all* Claude-Code-specific interpretation — preserving every bit of today's working content-parsing logic unchanged, adding native-hook mapping and correlation alongside it, not instead of it — emitting a small common vocabulary onto one shared event bus that `main.js` consumes.

**Architecture:** Ownership between a producer and its adapter is fixed at configuration time (a watch registration, a hook-tag registration), so producers call their owning adapter directly — no broadcast, no runtime filtering. `ClaudeCodeAdapter` is the only module that knows what a `tool_use` or `agent_id` means; it receives raw signals from both producers, correlates between them (e.g. a file-watch idle-timeout only becomes a real backstop `subagent.stop` if no hook-sourced one already arrived), and emits onto a plain `EventEmitter` bus. A future second agent is purely additive: a new watch registration, a new hook tag, one new adapter module — zero changes to the producers, the bus, or `main.js`.

**Tech Stack:** Node.js, Electron (`http` for the local listener), Jest.

**Spec:** `docs/superpowers/specs/2026-12-10-agent-agnostic-activity-detection-design.md`

## Global Constraints

- The generic file watcher and generic hook listener must have zero Claude-Code-specific knowledge — not a single reference to `tool_use`, `agent_id`, `SubagentStart`, or any other Claude Code vocabulary anywhere in their code or tests. If a test for either needs a realistic fixture, use a made-up, clearly-not-Claude-shaped format to prove the point.
- `~/.claude/settings.json`'s `hooks` object is shared with other tools (peon-ping already registers 8 events there, confirmed live). Installing peon-pet's own hooks must merge additively into existing per-event arrays — never overwrite or remove another tool's entry.
- Claude Code hook payload fields, confirmed during design: `PreToolUse`/`PostToolUse` carry `session_id`, `tool_name`, `tool_input`, `tool_use_id`, `hook_event_name`, and (inside a sub-agent) `agent_id`/`agent_type`. `SubagentStart`/`SubagentStop` carry `agent_id`/`agent_type`; `SubagentStop` also carries `agent_transcript_path`/`last_assistant_message`. No documented `parent_tool_use_id` field exists anywhere — do not design around one.
- A sub-agent that is forcibly stopped/aborted does **not** fire `SubagentStop` (empirically confirmed on a live session during design). The file watcher's idle-timeout backstop is load-bearing, not optional polish — nothing may assume a hook-sourced stop is guaranteed to arrive.
- A hook added to `~/.claude/settings.json` takes effect immediately for an already-running session — no restart required (empirically confirmed during design).
- The native-hook CLI script (`bin/peon-pet-claude-hook.js`) runs synchronously in Claude Code's own hook pipeline for several events — it must never hang, throw uncaught, or block meaningfully, and it does **no interpretation of its own**: read stdin, tag the payload, POST it raw, exit 0 always.
- Every one of today's `lib/jsonl-watcher.js` content-parsing behaviors (turn-duration→Stop, assistant tool-use/text tracking, user tool-result/failure tracking, foreground-subagent `agent_progress` detection) must still exist after this plan, re-expressed through the common vocabulary — none of it is being deleted, only relocated and re-pointed.

## Review Focus

- **A sub-agent is killed/crashes mid-task** — `subagent.stop` must still eventually fire via the file watcher's idle-timeout, correlated inside `ClaudeCodeAdapter` against whether a hook-sourced stop already arrived, on a bounded timeout.
- **A session or sub-agent already running before peon-pet's hook is registered** — must be discovered via the watcher's startup scan, not silently invisible until its next hook-visible event.
- **A long, tool-free assistant response** — the session must stay hot via the file watcher's continuous-activity signal, not cool down mid-turn just because no `tool.start` is in flight.
- **A hook-sourced and a file-sourced signal for the same real event must not double-fire a one-shot action** — e.g. a sub-agent despawn must not happen twice for the same `agentId`.
- **Re-installing peon-pet's hooks must not duplicate or clobber entries**, and must leave every other tool's entries (confirmed: peon-ping's) untouched.

---

## Task 1: Generic file watcher (extract today's plumbing, strip all Claude-Code content knowledge)

**Files:**
- Create: `lib/fs-activity-watcher.js`
- Test: `tests/fs-activity-watcher.test.js`

**Interfaces:**
- Consumes: none (foundation layer).
- Produces: `createFsActivityWatcher()` returning `{ watch(registration), unwatch(root), start(), stop() }`. `registration` is `{ root, glob, idleTimeoutMs, onNewContent(filePath, newText, { isStartup }), onIdle(filePath) }` — the caller (an adapter) supplies its own root directory, its own glob (e.g. `'**/*.jsonl'`), its own idle timeout, and its own two callbacks. `watch()` can be called more than once with different registrations (one per watched root); each root's events only ever reach *that* registration's callbacks — there is no broadcast to other registrations. `start()` performs each registered root's startup scan (calling `onNewContent(..., { isStartup: true })` once per already-existing matching file) then begins live watching (dual `fs.watch` + poll, matching today's `lib/jsonl-watcher.js` mechanism, extracted unchanged); `stop()` tears everything down.

- [ ] **Step 1: Write the failing tests**

Use a temp directory and a made-up, non-Claude file format (e.g. plain `.log` files with arbitrary text) to prove genericness:
```js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFsActivityWatcher } = require('../lib/fs-activity-watcher');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'peon-pet-fsw-test-')); }

describe('createFsActivityWatcher', () => {
  test('startup scan calls onNewContent with isStartup:true for a pre-existing file', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'a.log'), 'hello\n');
    const calls = [];
    const watcher = createFsActivityWatcher();
    watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 1000, onNewContent: (fp, text, meta) => calls.push({ fp, text, meta }), onIdle: () => {} });
    await watcher.start();
    expect(calls.length).toBe(1);
    expect(calls[0].meta.isStartup).toBe(true);
    expect(calls[0].text).toBe('hello\n');
    await watcher.stop();
  });

  test('a live file append calls onNewContent with isStartup:false', async () => {
    const dir = tmpDir();
    const fp = path.join(dir, 'b.log');
    fs.writeFileSync(fp, '');
    const watcher = createFsActivityWatcher();
    const calls = [];
    watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 1000, onNewContent: (f, text, meta) => calls.push({ f, text, meta }), onIdle: () => {} });
    await watcher.start();
    fs.appendFileSync(fp, 'new line\n');
    await new Promise(r => setTimeout(r, 600)); // allow a poll cycle
    expect(calls.some(c => c.text === 'new line\n' && c.meta.isStartup === false)).toBe(true);
    await watcher.stop();
  });

  test('onIdle fires after idleTimeoutMs of no new content on a watched file', async () => {
    const dir = tmpDir();
    const fp = path.join(dir, 'c.log');
    fs.writeFileSync(fp, 'x\n');
    const idled = [];
    const watcher = createFsActivityWatcher();
    watcher.watch({ root: dir, glob: '*.log', idleTimeoutMs: 300, onNewContent: () => {}, onIdle: (f) => idled.push(f) });
    await watcher.start();
    await new Promise(r => setTimeout(r, 500));
    expect(idled).toEqual([fp]);
    await watcher.stop();
  });

  test('two separate watch() registrations never cross-deliver events', async () => {
    const dirA = tmpDir(), dirB = tmpDir();
    fs.writeFileSync(path.join(dirA, 'a.log'), 'A\n');
    fs.writeFileSync(path.join(dirB, 'b.log'), 'B\n');
    const seenA = [], seenB = [];
    const watcher = createFsActivityWatcher();
    watcher.watch({ root: dirA, glob: '*.log', idleTimeoutMs: 1000, onNewContent: (f, t) => seenA.push(t), onIdle: () => {} });
    watcher.watch({ root: dirB, glob: '*.log', idleTimeoutMs: 1000, onNewContent: (f, t) => seenB.push(t), onIdle: () => {} });
    await watcher.start();
    expect(seenA).toEqual(['A\n']);
    expect(seenB).toEqual(['B\n']);
    await watcher.stop();
  });
});
```

- [ ] **Step 2: Run to verify RED, then implement `lib/fs-activity-watcher.js`**

Extract the generic mechanics directly from today's `lib/jsonl-watcher.js`: `_scan`/`_registerFile`/`_watchFile`'s directory-walk-and-register logic (generalized from "projects dir + UUID.jsonl" to an arbitrary `root`+`glob`), `_readNewLines`'s offset-tracking incremental read (unchanged algorithm), the dual `fs.watch`+`setInterval` poll pattern, and `_watchSubagentFile`'s idle-timer pattern (generalized to `onIdle`, no longer specific to "subagent"). None of `lib/jsonl-watcher.js`'s `_processLine`/`_handleSystem`/`_handleAssistant`/`_handleUser`/`_handleProgress`/`_resetPermissionTimer` content-interpretation comes along — this module only ever hands raw new text to `onNewContent`.
Run `npm test -- fs-activity-watcher` — expect PASS.

- [ ] **Step 3: Run the full suite, then commit**

```bash
git add lib/fs-activity-watcher.js tests/fs-activity-watcher.test.js
git commit -m "feat: extract generic, agent-blind filesystem activity watcher"
```

---

## Task 2: Generic hook listener + common vocabulary

**Files:**
- Create: `lib/activity-events.js`
- Create: `lib/hook-listener.js`
- Test: `tests/activity-events.test.js`
- Test: `tests/hook-listener.test.js`

**Interfaces:**
- Consumes: none.
- Produces:
  - `lib/activity-events.js` exports `EVENT_TYPES` (the 12 common-vocabulary type strings: `session.start`, `session.end`, `prompt.submit`, `turn.end`, `tool.start`, `tool.end`, `tool.failed`, `permission.required`, `compact.start`, `subagent.start`, `subagent.stop`, `activity.seen`, `state.sync`) and `isValidEvent(event)` (checks `type` is one of `EVENT_TYPES`, `sessionId` is a string, and `agentId`/`toolUseId`, if present, are strings).
  - `lib/hook-listener.js` exports `createHookListener()` returning `{ start(), stop(), port, registerAgent(tag, handler) }`. `registerAgent(tag, handler)` associates an agent tag (e.g. `'claude-code'`) with a handler function `(rawPayload) => void`. A `POST /event` body shaped `{ agent: '<tag>', payload: {...} }` looks up `handler` for that tag and calls it directly with `payload` — no validation of `payload`'s shape here (that's the agent's own hook-mapping job, not this generic listener's); responds `404` if no handler is registered for the tag, `400` for a malformed envelope (missing `agent` or `payload`). Binds `127.0.0.1` only. `start()` picks an OS-assigned ephemeral port, reported via `.port`.

- [ ] **Step 1: Write the failing tests for `isValidEvent`** (same as the original Task 1 draft of this plan — unchanged, still correct)

```js
const { EVENT_TYPES, isValidEvent } = require('../lib/activity-events');

describe('isValidEvent', () => {
  test('accepts a minimal valid event', () => {
    expect(isValidEvent({ type: 'session.start', sessionId: 'abc' })).toBe(true);
  });
  test('accepts an event with agentId and toolUseId', () => {
    expect(isValidEvent({ type: 'tool.start', sessionId: 'abc', agentId: 'agent-1', toolUseId: 'tool-1' })).toBe(true);
  });
  test('rejects an unknown type', () => {
    expect(isValidEvent({ type: 'not.a.real.event', sessionId: 'abc' })).toBe(false);
  });
  test('rejects a missing sessionId', () => {
    expect(isValidEvent({ type: 'session.start' })).toBe(false);
  });
  test('EVENT_TYPES contains exactly the 12 documented event types', () => {
    expect([...EVENT_TYPES].sort()).toEqual([
      'activity.seen', 'compact.start', 'permission.required', 'prompt.submit',
      'session.end', 'session.start', 'state.sync', 'subagent.start', 'subagent.stop',
      'tool.end', 'tool.failed', 'tool.start', 'turn.end',
    ]);
  });
});
```

- [ ] **Step 2: Run RED, implement `lib/activity-events.js`, run GREEN**

- [ ] **Step 3: Write the failing tests for the hook listener's registration-and-dispatch**

```js
const http = require('http');
const { createHookListener } = require('../lib/hook-listener');

function postJson(port, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/event', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      (res) => { let chunks = ''; res.on('data', c => chunks += c); res.on('end', () => resolve({ status: res.statusCode, body: chunks })); });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

describe('createHookListener', () => {
  test('dispatches to the handler registered for the matching agent tag only', async () => {
    const seenByA = [], seenByB = [];
    const listener = createHookListener();
    listener.registerAgent('agent-a', (p) => seenByA.push(p));
    listener.registerAgent('agent-b', (p) => seenByB.push(p));
    await listener.start();
    await postJson(listener.port, { agent: 'agent-a', payload: { hello: 'world' } });
    expect(seenByA).toEqual([{ hello: 'world' }]);
    expect(seenByB).toEqual([]);
    await listener.stop();
  });

  test('responds 404 for a tag with no registered handler', async () => {
    const listener = createHookListener();
    await listener.start();
    const res = await postJson(listener.port, { agent: 'nobody-registered', payload: {} });
    expect(res.status).toBe(404);
    await listener.stop();
  });

  test('responds 400 for a malformed envelope', async () => {
    const listener = createHookListener();
    await listener.start();
    const res = await postJson(listener.port, { not: 'the right shape' });
    expect(res.status).toBe(400);
    await listener.stop();
  });

  test('exposes the OS-assigned port after start()', async () => {
    const listener = createHookListener();
    await listener.start();
    expect(typeof listener.port).toBe('number');
    expect(listener.port).toBeGreaterThan(0);
    await listener.stop();
  });
});
```

- [ ] **Step 4: Run RED, implement `lib/hook-listener.js` (built on Node's `http` module, no new dependency), run GREEN**

- [ ] **Step 5: Run the full suite, then commit**

```bash
git add lib/activity-events.js lib/hook-listener.js tests/activity-events.test.js tests/hook-listener.test.js
git commit -m "feat: add common activity vocabulary and generic tag-dispatching hook listener"
```

---

## Task 3: `ClaudeCodeAdapter` — the one module owning all Claude-Code-specific interpretation

**Files:**
- Create: `lib/claude-code-adapter.js`
- Test: `tests/claude-code-adapter.test.js`
- Delete: `lib/jsonl-watcher.js`, `tests/jsonl-watcher.test.js` (fully superseded — their generic parts moved to Task 1, their Claude-specific parts move here)

**Interfaces:**
- Consumes: `createFsActivityWatcher` (Task 1), `createHookListener` (Task 2, via its `registerAgent`), `EVENT_TYPES`/`isValidEvent` (Task 2).
- Produces: `createClaudeCodeAdapter({ fsWatcher, hookListener })` returning an `EventEmitter` (matching today's `JsonlWatcher extends EventEmitter` convention) with a `start()`/`stop()` pair. On construction, it calls `fsWatcher.watch({...})` with Claude Code's own root (`~/.claude/projects`), glob, and idle timeout, and `hookListener.registerAgent('claude-code', adapter._onHookEvent)`. It emits `'activity-event'` with a common-vocabulary event object (Task 2's shape) for every signal it produces, from either source.

**This task's job is relocation, not reinvention — carry every behavior below forward exactly, re-pointed to the common vocabulary:**

- [ ] **Step 1: Write the failing tests — content-parsing behaviors (ported from today's `tests/jsonl-watcher.test.js`, re-expressed against the new emitted vocabulary)**

One test per existing behavior in `lib/jsonl-watcher.js`, with the same inputs, asserting the new common-vocabulary output instead of the old Claude-named one. At minimum:
- A `system`/`turn_duration` record → `'turn.end'` emitted (was `Stop`).
- An `assistant` record with `tool_use` content → `'tool.start'` emitted with the right `toolUseId` (was added to `pendingTools`, no event).
- An `assistant` record with non-empty `text` content and no tool use → `'prompt.submit'`-shaped activity is **not** the right mapping anymore (that event name is reserved for a *real* user-submitted prompt now, per the design) — this plan's Step 1 should instead assert this case now produces `'activity.seen'` (the tool-free "still working" signal the design added), not a renamed `UserPromptSubmit`. Flag this explicitly in your test names so a reviewer can see the semantic shift was deliberate, not a drop.
- A `user` record with a `tool_result` → `'tool.end'` for the matching `toolUseId` (was removed from `pendingTools`); `is_error: true` also emits `'tool.failed'`.
- A `user` record with a `tool_result` matching a tracked foreground-subagent tool id → `'subagent.stop'` with that id as `agentId` (was the foreground `SubagentStop` path).
- A `progress`/`agent_progress` record → `'subagent.start'` (first time) and `'activity.seen'` tagged with that `agentId` (was `SubagentStart`/`SubagentActivity`) — this is the foreground/sync sub-agent path; keep it entirely, it has no hook equivalent since it's driven by records embedded in the *main* session's own file.
- Startup scan of a pre-existing session/sub-agent file → `'state.sync'` (was `SessionSeen`/the old startup `SubagentStart`).
- No more `PERMISSION_EXEMPT_TOOLS` anywhere, and no 7-second guessed `_resetPermissionTimer`-equivalent — confirm with a test that a `Task`/`Agent`/`AskUserQuestion` tool-use record still emits `'tool.start'` like any other tool (nothing is exempted from this signal anymore; the real `permission.required` now comes only from a genuine `PermissionRequest`/`Notification` **hook**, tested in Step 2 below, not inferred from file content timing at all).

- [ ] **Step 2: Write the failing tests — native-hook mapping**

One test per row of this table (payload field names from the Global Constraints section):

| Native `hook_event_name` | Common event produced |
|---|---|
| `SessionStart` | `{ type: 'session.start', sessionId }` |
| `SessionEnd` | `{ type: 'session.end', sessionId }` |
| `UserPromptSubmit` | `{ type: 'prompt.submit', sessionId }` |
| `Stop` | `{ type: 'turn.end', sessionId }` |
| `PreToolUse` | `{ type: 'tool.start', sessionId, toolUseId, agentId? }` |
| `PostToolUse` | `{ type: 'tool.end', sessionId, toolUseId, agentId? }` |
| `PostToolUseFailure` | `{ type: 'tool.failed', sessionId, toolUseId, agentId? }` |
| `SubagentStart` | `{ type: 'subagent.start', sessionId, agentId, agentType }` |
| `SubagentStop` | `{ type: 'subagent.stop', sessionId, agentId, agentType }` |
| `Notification` / `PermissionRequest` | `{ type: 'permission.required', sessionId }` |
| `PreCompact` | `{ type: 'compact.start', sessionId }` |
| anything else | no event emitted |

Plus:
```js
test('a PreToolUse without agent_id (main-session tool call) omits agentId from the emitted event', () => { /* ... */ });
test('a PreToolUse with agent_id (sub-agent tool call) includes agentId', () => { /* ... */ });
```

- [ ] **Step 3: Write the failing tests — correlation between the two sources**

```js
test('a file-watch idle-timeout does NOT emit a backstop subagent.stop if a hook-sourced one already arrived for that agentId', () => {
  // feed the adapter a hook-sourced SubagentStop for agentId 'ag1' (via its hook-handling entry point),
  // then simulate the fsWatcher's onIdle firing for the corresponding sub-agent file,
  // assert only one 'subagent.stop' was ever emitted for 'ag1'
});
test('a file-watch idle-timeout DOES emit a backstop subagent.stop if no hook-sourced one ever arrived', () => {
  // simulate SubagentStart (either source), then onIdle firing with no SubagentStop in between,
  // assert a 'subagent.stop' is emitted for that agentId
});
```

- [ ] **Step 4: Run RED, implement `lib/claude-code-adapter.js`, run GREEN**

Move `lib/jsonl-watcher.js`'s `_handleSystem`/`_handleAssistant`/`_handleUser`/`_handleProgress` bodies here essentially unchanged (same conditions, same field access), only changing what gets emitted (common vocabulary instead of Claude-named events) and removing `PERMISSION_EXEMPT_TOOLS`/`_resetPermissionTimer` per Step 1's last bullet. Add the hook-mapping table from Step 2 as a second entry point (`_onHookEvent(payload)`, registered with the hook listener). Add the correlation `Set` from Step 3 (agentIds with a recent real stop), consulted by the callback passed to `fsWatcher.watch({..., onIdle: ...})`.

- [ ] **Step 5: Delete `lib/jsonl-watcher.js` and `tests/jsonl-watcher.test.js`**

Confirm nothing else in the codebase still requires `lib/jsonl-watcher.js` (Task 5 updates `main.js`'s one remaining reference) before deleting.

- [ ] **Step 6: Run the full suite, then commit**

```bash
git add lib/claude-code-adapter.js tests/claude-code-adapter.test.js
git rm lib/jsonl-watcher.js tests/jsonl-watcher.test.js
git commit -m "feat: add ClaudeCodeAdapter, preserving all existing detection logic and adding native-hook mapping"
```

---

## Task 4: Hook installer + the (deliberately dumb) hook script

**Files:**
- Create: `lib/hook-installer.js`
- Create: `bin/peon-pet-claude-hook.js`
- Modify: `lib/cli/settings.js` (or a new `lib/cli/hooks.js` — implementer's call, matching whichever fits this file's existing organization better)
- Test: `tests/hook-installer.test.js`

**Interfaces:**
- Consumes: none new.
- Produces: `lib/hook-installer.js` exports `installHooks(settingsPath, { hookCommand })` and `uninstallHooks(settingsPath)`. `installHooks` reads the existing JSON (or starts from `{}`), and for each native event in Task 3's mapping table's left column, appends `{ matcher: '', hooks: [{ type: 'command', command: hookCommand }] }` to that event's array **only if an entry with this exact `command` isn't already present** — every other existing entry (any other tool's, confirmed-live peon-ping's) is left untouched. `uninstallHooks` removes only entries whose `command` exactly matches.
- `bin/peon-pet-claude-hook.js`: reads stdin fully, `JSON.parse`s it inside a `try` (silent exit 0 on any failure), POSTs `{ agent: 'claude-code', payload: <parsed> }` to `http://127.0.0.1:<port>/event` (port read from an env var or well-known file written by `main.js` — Task 5 decides which), with a short request timeout (e.g. 200ms) so it can never meaningfully block Claude Code's hook pipeline, and **always exits 0** regardless of outcome. It does no interpretation at all — the mapping lives entirely in Task 3's adapter.

- [ ] **Step 1: Write the failing tests for `installHooks`/`uninstallHooks`**

```js
test('installHooks adds entries to a file with no hooks key at all', () => { /* ... */ });
test('installHooks appends to an existing event array without disturbing another tool\'s entry', () => {
  // seed settings.json with a peon-ping-shaped entry under 'SessionStart', call installHooks,
  // assert the peon-ping entry is still present AND peon-pet's own entry was appended
});
test('installHooks is idempotent: calling it twice produces exactly one peon-pet entry per event', () => { /* ... */ });
test('uninstallHooks removes only peon-pet\'s entries, leaving other tools\' entries intact', () => { /* ... */ });
test('uninstallHooks on a file with no peon-pet hooks is a no-op', () => { /* ... */ });
```

- [ ] **Step 2: Run RED, implement `lib/hook-installer.js`, run GREEN**

- [ ] **Step 3: Implement `bin/peon-pet-claude-hook.js` and wire the CLI command**

No automated test for either (thin I/O wrappers — matches this codebase's established boundary for CLI entry points and `main.js`-adjacent executables).

- [ ] **Step 4: Manually verify**

Install against a real (backed-up-first) `~/.claude/settings.json`; confirm peon-ping's existing entries are untouched; install a second time and confirm no duplicates; uninstall and confirm only peon-pet's entries are gone.

- [ ] **Step 5: Run the full suite, then commit**

```bash
git add lib/hook-installer.js bin/peon-pet-claude-hook.js lib/cli/settings.js tests/hook-installer.test.js
git commit -m "feat: add safe, idempotent hook installer and the Claude Code hook script"
```

---

## Task 5: Wire `main.js` to the adapter's event bus

**Files:**
- Modify: `main.js`

**Interfaces:**
- Consumes: `createFsActivityWatcher` (Task 1), `createHookListener` (Task 2), `createClaudeCodeAdapter` (Task 3).
- Produces: none new — integration glue.

No automated test exists for `main.js`; verification here is manual.

- [ ] **Step 1: Construct the three pieces and start them**

Replace the old `pollingWatcher = new JsonlWatcher()` construction with: a shared `fsWatcher`, a shared `hookListener`, and `const claudeAdapter = createClaudeCodeAdapter({ fsWatcher, hookListener })`. Start all three. Write `hookListener.port` to a well-known file (ephemeral, changes per run) that `bin/peon-pet-claude-hook.js` (Task 4) reads — consistent with the file-watching config path's existing conventions.

- [ ] **Step 2: Write `handleActivityEvent(event)`, subscribed to `claudeAdapter.on('activity-event', handleActivityEvent)`**

Dispatch on `event.type` — this is the same mapping the original draft of this plan specified, unchanged by this correction:
- `'session.start'` / `'state.sync'` (no `agentId`) → tracker dedup/update; `'session.start'` animates, `'state.sync'` doesn't (matches today's `SessionSeen`-is-silent behavior).
- `'session.end'` → `tracker.remove`, `sessionCwds.delete`.
- `'prompt.submit'` → `tracker.update` (resets to hot); animation choice (typing) is the implementer's call, state it.
- `'tool.start'` (no `agentId`) → main-session pending-tools bookkeeping; (with `agentId`) → `touchSubagentActivity(event.agentId)`.
- `'tool.end'` → inverse bookkeeping of `'tool.start'`.
- `'tool.failed'` → failure animation.
- `'turn.end'` → completion animation, clear pending-tools for that session.
- `'permission.required'` → permission animation.
- `'compact.start'` → compaction animation.
- `'subagent.start'` → `touchSubagentActivity(event.agentId)`.
- `'subagent.stop'` → `removeKnownSubagent(event.agentId)`.
- `'activity.seen'` (no `agentId`) → `tracker.update` for the main session; (with `agentId`) → `touchSubagentActivity(event.agentId)`.

- [ ] **Step 3: Remove the old wiring**

Delete the old `pollingWatcher.on('session-event', ...)`/`pollingWatcher.on('subagent-event', ...)` listeners, the old `handleSessionEvent` function, and any remaining `PERMISSION_EXEMPT_TOOLS`-adjacent code in `main.js` outside what Task 3 already removed from the (now-deleted) `lib/jsonl-watcher.js`.

- [ ] **Step 4: Manually verify end-to-end**

Install Task 4's hooks against a real `~/.claude/settings.json` (backed up first). Launch `npm run dev`. Trigger a real tool call and confirm the dot stays hot. Spawn a real sub-agent and confirm its window appears and despawns correctly (both via the hook path and, separately, by forcibly killing one, via the backstop). Trigger a long tool-free response and confirm the dot stays hot via `activity.seen`. Uninstall the test hooks afterward.

- [ ] **Step 5: Confirm `docs/ceap-spec.md`'s Event Mapping table still matches reality**

`docs/ceap-spec.md`'s "Event Mapping" section was already updated during this plan's design phase to map from the common vocabulary (`session.start`→`waking`, `prompt.submit`→`typing`, `turn.end`→`celebrate`, `permission.required`→`alarmed`, `compact.start`→`alarmed`, `tool.failed`→`annoyed`) instead of Claude Code's native event names, and already notes that `main.js`'s `handleActivityEvent` (built in Step 2 above) is the mapping's actual home. This step is verification, not a fresh edit: if Step 2's implementation ends up choosing different animation triggers than the design doc assumed (e.g. for `prompt.submit`, which Step 2 explicitly left as an implementer's call), update the already-edited table to match what was actually built, rather than leaving it to drift again immediately.

- [ ] **Step 6: Run the full suite, then commit**

```bash
git add main.js
git commit -m "feat: wire main.js to ClaudeCodeAdapter's activity-event bus"
```
