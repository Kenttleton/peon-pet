# Manual Testing: Activity Detection

peon-pet works out what Claude Code is doing from two sources. One is a
generic file watcher (`lib/fs-activity-watcher.js`) that tails the transcripts
under `~/.claude/projects/`. The other is a generic local hook listener
(`lib/hook-listener.js`) that receives Claude Code's native hook payloads
through `bin/peon-pet-claude-hook.js`. One adapter (`lib/claude-code-adapter.js`)
turns both into a small common event vocabulary (`lib/activity-events.js`),
and `main.js` (`handleActivityEvent`) turns those events into dots,
animations and sub-agent windows. This design replaced the old hardcoded
`lib/jsonl-watcher.js`.

Unit tests cover each piece well, including real-filesystem watcher tests.
Some behavior was never checked against a real Claude Code session or a real
`~/.claude/settings.json`, because that needs a person working in their own
live environment. This doc is the checklist for doing that. Run it before
releasing changes to any of the files above, and use it to diagnose
activity-detection bugs.

---

## Prerequisites

1. **Back up your Claude Code settings** before installing any hooks:
   ```bash
   cp ~/.claude/settings.json ~/.claude/settings.json.bak
   ```
   To restore: `cp ~/.claude/settings.json.bak ~/.claude/settings.json`.

2. **Install / uninstall peon-pet's hooks** (from the repo root; drop the
   `node bin/peon-pet.js` prefix if you've run `npm link`):
   ```bash
   node bin/peon-pet.js hooks install     # adds one entry per hook event
   node bin/peon-pet.js hooks uninstall   # removes only peon-pet's entries
   ```
   The installer writes into `~/.claude/settings.json`. It refuses to touch
   the file if the file isn't valid JSON, and it writes atomically. Each
   entry's command is `node "<repo>/bin/peon-pet-claude-hook.js"`. The
   events it registers are the keys of `HOOK_EVENT_MAP` in
   `lib/claude-code-adapter.js`: SessionStart, SessionEnd,
   UserPromptSubmit, Stop, PreToolUse, PostToolUse, PostToolUseFailure,
   SubagentStart, SubagentStop, Notification, PermissionRequest and
   PreCompact.

3. **Launch the app in dev mode:**
   ```bash
   npm run dev
   ```
   This builds the renderer and launches Electron with `--dev`, which opens
   DevTools and enables debug-level logging.

4. **Turn on renderer event logging.** Only needed outside dev mode —
   `npm run dev` already loads the renderer with `?debug=1` and this is on
   by default. If you're running a packaged build instead, do this once (it
   survives reloads) in the main pet window's DevTools console:
   ```js
   localStorage.setItem('peon-pet-debug', '1'); location.reload();
   ```
   The console then shows every `peon-event received { anim, event }`
   (animations) and every `session-update received { count, hot, warm, cold }`
   (dot states). The heartbeat sends a `session-update` every **5 s**, so
   seeing one at that steady rate is normal. Look for extra traffic on top
   of that rhythm.

5. **Optional: tap the raw file-sourced event bus.** `main.js` doesn't log
   adapter events. To see exactly what the adapter emits from the
   transcripts, run this from the repo root in a second terminal. It's
   read-only and can run alongside the app, but it can't see hook-sourced
   events:
   ```bash
   node -e "
   const { createFsActivityWatcher } = require('./lib/fs-activity-watcher');
   const { createClaudeCodeAdapter } = require('./lib/claude-code-adapter');
   const fsWatcher = createFsActivityWatcher();
   const adapter = createClaudeCodeAdapter({ fsWatcher, hookListener: { registerAgent() {} } });
   adapter.on('activity-event', (e) => {
     const age = e.timestamp ? ' (replayed, ' + Math.round((Date.now() - e.timestamp) / 1000) + 's old)' : '';
     console.log(new Date().toISOString(), JSON.stringify(e) + age);
   });
   fsWatcher.start();
   "
   ```
   Events with a `timestamp` come from startup replay of a recent
   transcript. Events without one are live.

---

## Key timing values

These are the numbers the scenarios below rely on, as of this writing. If a
scenario's result looks borderline, check the constant first, because it may
have changed.

| Value | Where | Current |
|---|---|---|
| Startup staleness cutoff. Older transcripts are tracked from their end, not replayed. | `STARTUP_MAX_AGE_MS`, `lib/claude-code-adapter.js` | 10 min |
| Sub-agent file idle timeout. A quiet sub-agent file is checked for stop. | `IDLE_TIMEOUT_MS`, `lib/claude-code-adapter.js` | 5 s |
| Sub-agent hard busy bound. How long an outstanding tool call can hold off the idle stop. | `SUBAGENT_MAX_BUSY_MS`, `lib/claude-code-adapter.js` | 5 min |
| Grace window after a stop. Trailing writes in this window are ignored. | `STOP_GRACE_MS`, `lib/claude-code-adapter.js` | 3 s |
| Cross-source dedupe window for turn.end and tool.failed | `CROSS_SOURCE_DEDUPE_MS`, `lib/claude-code-adapter.js` | 10 s |
| Dedupe window for permission.required | `PERMISSION_DEDUPE_MS`, `lib/claude-code-adapter.js` | 60 s |
| Main-session in-flight keep-alive bound, measured as silence since the session's last signal | `IN_FLIGHT_MAX_SILENCE_MS`, `main.js` | 10 min |
| Sub-agent window TTL sweep, the last-resort despawn | `SUB_AGENT_TTL_MS`, `main.js` | 10 min |
| Heartbeat interval | `setInterval(..., 5000)`, `main.js` | 5 s |
| Dot phases (hot / warm / cold) | `hotSeconds` / `warmSeconds` / `coldSeconds` config | 30 s / 120 s / 120 s |

---

## Verification scenarios

Each scenario lists **Setup**, **Do** and **Expect**. Mark each one
pass/fail and note your Claude Code version: `claude --version`.

### A. Startup and idle behavior (no hooks needed)

- [ ] **A1. A large existing `~/.claude/projects` doesn't stall startup or create phantom activity.**
  *Setup:* a real `~/.claude/projects` with many old sessions and no Claude
  Code session active in the last 10 minutes. *Do:* `npm run dev`.
  *Expect:* the pet appears promptly, with no long hang. No dots are hot, no
  sub-agent windows spawn and no animation plays. The event tap shows
  nothing for transcripts older than 10 minutes.

- [ ] **A2. A recently active session replayed at startup settles quickly and isn't freshly hot.**
  *Setup:* use Claude Code for a turn, quit it, wait about 2 minutes, then
  launch the app. *Expect:* the session shows up as a dot that's warm, not
  hot, within one heartbeat tick (5 s). It goes cold and then disappears on
  the normal warm and cold timers, which takes about 4 minutes with
  defaults. In the event tap, every replayed event carries the same
  `timestamp`, roughly 2 minutes old.

- [ ] **A3. A session killed mid-tool-call before launch doesn't get a fresh 10-minute hot window.**
  *Setup:* in Claude Code, start a long tool call (`sleep 600` in Bash).
  Kill the terminal while it runs, within the first minute and before Bash's
  2-minute default timeout (close the window, not Esc). Wait about 8
  minutes, then launch the app. *Expect:* the session is held hot for **at
  most about 2 minutes**, which is the rest of the 10-minute
  `IN_FLIGHT_MAX_SILENCE_MS` budget measured from the transcript's last
  write. After that it cools normally. It must **not** stay hot for about
  10 minutes after launch. In the event tap, the dangling `tool.start`
  carries the old timestamp.
  Before judging the result, confirm in the event tap that the last
  replayed event for this session really is an unmatched `tool.start`
  with no `tool.end` after it — if Claude Code managed to record a
  `tool_result` before the kill, there's no dangling tool and this quietly
  turns into a re-run of A2 instead.

- [ ] **A4. A session genuinely mid-tool-call when the app launches stays hot.**
  *Setup:* start `sleep 90` in Claude Code's Bash, then launch the app
  within a few seconds. *Expect:* the dot is hot right away and stays hot
  until the command finishes, then behaves normally.

- [ ] **A5. An idle app doesn't produce repeated sub-agent stop traffic.**
  *Setup:* app running with debug logging on and no Claude Code activity.
  Include at least one finished sub-agent transcript from the last 10
  minutes. *Do:* leave it for 2 or more minutes. *Expect:* the console shows
  only the steady 5 s `session-update` heartbeat. There are no bursts of
  extra `session-update` lines every few seconds, no sub-agent window
  flashing, and the event tap shows at most one `subagent.stop` per
  sub-agent, never a repeating one.

### B. Main-session activity (with and without hooks)

- [ ] **B1. A long single tool call keeps the dot hot the whole time.**
  *Do:* ask Claude Code to run `sleep 90` in Bash. *Expect:* the dot stays
  hot for the full 90 s and doesn't go warm partway through. This is the
  in-flight keep-alive working, since the transcript is silent while the
  tool runs. Run it both with and without hooks installed.

- [ ] **B2. A long text-only response keeps the dot hot.**
  *Do:* ask for a long prose answer with no tool calls, such as "write 800
  words about X". *Expect:* the dot stays hot while text streams in. This
  is driven by `activity.seen` from the transcript.

- [ ] **B3. With hooks installed, one turn produces exactly one celebrate.**
  *Do:* finish a normal turn. *Expect:* exactly one `peon-event received`
  with `anim: 'celebrate'` (`event: 'turn.end'`). The Stop hook and the
  transcript's `turn_duration` record describe the same turn end and are
  deduplicated.

- [ ] **B4. With hooks installed, a real permission prompt produces exactly one alarmed.**
  *Do:* trigger a tool that needs approval, and leave the prompt unanswered
  for 10 s or more. *Expect:* exactly one `alarmed`. The immediate
  PermissionRequest and the Notification (`permission_prompt`) that follows
  about 6 s later are deduplicated.

- [ ] **B5. Being idle doesn't falsely trigger alarmed.**
  *Do:* with hooks installed, finish a turn and leave Claude Code idle for
  60 s or more. *Expect:* no `alarmed`. Claude Code's `idle_prompt`
  Notification ("waiting for input") is deliberately ignored.

### C. Sub-agents

- [ ] **C1. A sub-agent that finishes normally despawns exactly once.**
  *Do:* ask for work that spawns a sub-agent (Task or Agent tool) and let it
  finish. *Expect:* its window appears, then disappears once when it
  finishes. It doesn't reappear a moment later when the sub-agent's last
  transcript lines land. Test with hooks, which use SubagentStop, and
  without them, which uses the file idle backstop about 5 s after the file
  goes quiet.

- [ ] **C2. A sub-agent running a long tool call doesn't flicker its window.**
  *Do:* have a sub-agent run something longer than the 5 s idle timeout,
  such as `sleep 60` in Bash. *Expect:* the window stays up for the whole
  tool call without despawning or respawning.

- [ ] **C3. A sub-agent killed mid-task despawns, eventually.**
  *Do:* while a sub-agent is working, press Esc to interrupt. *Expect:* its
  window despawns. Without hooks this can take **up to about 5 minutes** if
  the sub-agent had a tool call outstanding when it was killed. That's
  `SUBAGENT_MAX_BUSY_MS`, and it's accepted behavior, not a bug (see Known
  tradeoffs below). If no tool was outstanding, it despawns about 5 s after
  its file goes quiet. In any case the window must be gone within 10
  minutes (`SUB_AGENT_TTL_MS`).

- [ ] **C4. The main session stays hot (and its dot never disappears)
  while its background sub-agent is still working.** *Do:* dispatch a
  background sub-agent (the `Agent` tool — not `Task`, which blocks the
  main turn and is a different, already-covered path) that takes several
  minutes, e.g. one running a `sleep 180` Bash command. Watch the main
  dot, not just the sub-agent window. *Expect:* the main dot stays hot the
  whole time the sub-agent is working, and never fades to warm/cold or
  disappears, even though the main session's own turn ends almost
  immediately (the `Agent` tool's dispatch call returns right away — it's
  fire-and-forget). This was a confirmed bug: the main session's own
  `tool_use`/`tool_result` pair for the dispatch completes in under a
  second, so nothing kept the main session's dot alive for the sub-agent's
  actual, much longer run — every subsequent signal was tagged with the
  sub-agent's own `agentId` and only ever touched the sub-agent's own
  roster entry, never the parent session's. Confirmed against a real
  transcript: a `turn_duration` record (→ `turn.end`) fires with
  `pendingBackgroundAgentCount: 1` while the background agent is still
  running — the main turn genuinely, correctly ends; the fix is that the
  main session now stays hot anyway, for as long as that sub-agent is
  still in `knownSubagents` (same roster + TTL used for its own window).
  If this regresses, check `subagentParentSession` and the heartbeat loop
  right after the stale-sub-agent sweep in `main.js`.

### D. Hook installation

- [ ] **D1. Install leaves other tools' entries alone.** *Setup:* a settings
  file with another tool's hooks, such as peon-ping, if installed. *Do:*
  `hooks install`, then compare against the backup. A semantic diff avoids
  whitespace noise, because the file is re-serialized:
  `diff <(jq -S . ~/.claude/settings.json.bak) <(jq -S . ~/.claude/settings.json)`.
  *Expect:* the only change is one peon-pet entry added at the end of each
  event's array, for each event listed in Prerequisites. Every existing
  entry is unchanged and stays ahead of it, in its original order.

- [ ] **D2. Install is idempotent.** *Do:* copy the file after the first
  install, run `hooks install` again, and diff the two. *Expect:* no
  difference, and still exactly one peon-pet entry per event.

- [ ] **D3. Uninstall removes only peon-pet's entries.** *Do:* run `hooks
  uninstall` and run the semantic diff from D1 again. *Expect:* every
  peon-pet entry is gone and every other tool's entry is intact. One known,
  harmless difference: an event whose only entry was peon-pet's is left
  as an empty array (`"PreCompact": []`) instead of being removed. If the
  backup had no `hooks` key at all, you'll see `"hooks": { ...: [] }`.

- [ ] **D4. Installing into an already-running Claude Code session takes effect without a restart.**
  *Do:* with Claude Code open and the app running, run `hooks install`,
  wait a few seconds, then submit a prompt. *Expect:* the `typing`
  animation plays, which only comes from the UserPromptSubmit hook.
  `/hooks` inside Claude Code should list the new entries. Claude Code
  normally picks up `settings.json` edits after a short delay. If `/hooks`
  doesn't show them after a few seconds, its file watcher missed the
  change: restart the Claude Code session, and record that in your report.

- [ ] **D5. Without hooks, you know what's lost.** *Do:* `hooks uninstall`,
  restart Claude Code, and use it normally. *Expect:* these are **missing
  by design**, so don't report them as regressions:
  - **typing**: no `prompt.submit` comes from the transcript alone.
  - **alarmed** for permission prompts and compaction: the old 7 s
    pending-tool permission guess was removed.
  - **a clean session end**: a closed session's dot ages out hot, then
    warm, then cold, then disappears, instead of vanishing immediately.
  - **prompt sub-agent despawn after a kill**: see C3.

  These still work without hooks: **waking** on a new session, **celebrate**
  on turn end, **annoyed** on a failed tool, hot dots during tool calls and
  text, and sub-agent windows.

---

## Known, accepted tradeoffs

These are intentional. Don't file them as bugs unless the behavior goes past
the stated bound.

- **The sub-agent idle backstop's upper bound is about 5 minutes
  (`SUBAGENT_MAX_BUSY_MS`), not the old flat 5 seconds.** A sub-agent whose
  transcript goes quiet while it has an outstanding tool call is treated as
  busy, not finished, so long tool calls aren't falsely stopped. The cost is
  that a sub-agent killed mid-tool-call, with no hook-sourced SubagentStop,
  keeps its window for up to about 5 minutes. The 10-minute
  `SUB_AGENT_TTL_MS` sweep in `main.js` is the last-resort backstop.
- **A session replayed at app startup settles over the normal phase timers,
  not instantly.** Replayed events are stamped with the transcript's mtime.
  A replayed session that's older than `hotSeconds` drops from hot to warm
  on the first tick (5 s or less). It then needs the full `warmSeconds` and
  `coldSeconds` to disappear, because phases advance one per tick and each
  phase's clock restarts on entry. That's about 4 minutes with defaults.
  One exception: a replayed session whose transcript ends in an unresolved
  tool call is held hot until `IN_FLIGHT_MAX_SILENCE_MS` (10 min) **after
  the transcript's last write**, then settles as above. Since only
  transcripts written in the last 10 minutes are replayed, a dead session
  is never held hot for more than 10 minutes past its last write. A session
  that was live and in a tool call while the app was already running gets
  the same treatment.
- **A main session killed mid-tool-call while the app is running stays hot
  for up to 10 minutes** (`IN_FLIGHT_MAX_SILENCE_MS`). This is the same
  bound as above. It can't be told apart from a long, legitimate tool call
  until that budget runs out.

---

## If something fails: where to look

| Symptom | Look first at | Specifically |
|---|---|---|
| Startup stalls, or old sessions or sub-agents show up hot at launch (A1) | `lib/fs-activity-watcher.js` | `initialOffsetFor` (startup staleness seeding) and the startup `scan()` |
| A replayed session is hot, or held hot too long, at launch (A2, A3) | `lib/claude-code-adapter.js`, `main.js` | `_withReplayTimestamp` / `_stamp` (every replayed event must carry `timestamp`); `handleActivityEvent`'s `at` / `markSessionActive` / `lastSessionSignalAt`; the heartbeat's in-flight loop |
| Repeated stop traffic or window flashing while idle (A5) | `lib/fs-activity-watcher.js`, `lib/claude-code-adapter.js` | the idle timer in `watchFile` (it must only arm after real content); `_emitSubagentStop` (one stop per transition) |
| Dot goes warm during a long tool call (B1, A4) | `main.js` | `inFlightMainTools` bookkeeping in `handleActivityEvent` (tool.start/tool.end) and the heartbeat's keep-alive loop |
| Dot goes warm during a long text reply (B2) | `lib/claude-code-adapter.js` | `_handleAssistant` (`activity.seen` for text-only content) |
| Two celebrates, or two alarmeds, per occurrence (B3, B4) | `lib/claude-code-adapter.js` | `_passesCrossSourceDedupe`, its windows, and the `_onHookEvent` permission/turn.end branches |
| Alarmed while idle (B5) | `lib/claude-code-adapter.js` | `_onHookEvent`'s `notification_type` filter |
| Sub-agent window respawns after finishing, or never despawns (C1, C3) | `lib/claude-code-adapter.js`, then `main.js` | `_subagentStatus` / `STOP_GRACE_MS`, `_checkSubagentIdle`; `removeKnownSubagent` and the TTL sweep in `main.js` |
| Main dot cools or disappears while its own sub-agent is still working (C4) | `main.js` | `subagentParentSession` and the keep-alive loop over `knownSubagents.keys()` in the heartbeat, right after the stale-sub-agent sweep |
| Sub-agent window flickers during a long tool (C2) | `lib/claude-code-adapter.js` | `_subagentInFlight` (fed from both hooks and `_trackSubagentToolsFromText`) and `_checkSubagentIdle`'s busy re-check |
| Install duplicates, reorders or removes other entries (D1 to D3) | `lib/hook-installer.js` | `installHooks` / `uninstallHooks` (exact-`command` matching); `lib/cli/hooks.js` for the CLI wiring |
| Hooks installed but no hook-driven animations (D4) | `bin/peon-pet-claude-hook.js`, `lib/hook-listener.js` | the port file (`activity-hook-port.json` in the app's userData dir, written by `main.js` at startup); run `/hooks` in Claude Code; the hook script exits 0 silently on any failure |
| Wrong animation for an event | `lib/session-tracker.js` | `EVENT_TO_ANIM` |

When reporting, include the scenario ID, your Claude Code version,
whether hooks were installed, the relevant DevTools console lines, and the
event-tap output if you ran it.
