# Agent-Agnostic Activity Detection

**Date:** 2026-12-10

**Status:** Design — pending approval

## Intent and why

Today's activity detection is two things at once, both wrong in the same direction: it only recognizes **tool use** as "the agent is working" (a long pure-text response with no tool call in flight isn't visible as activity at all), and it's **hardcoded to Claude Code** specifically — `lib/jsonl-watcher.js` parses `~/.claude/projects/**/*.jsonl` directly, with Claude's own event vocabulary (`SessionStart`, `PreToolUse`, `SubagentStart`, ...) baked into the parser, no seam for any other agent. Two concrete bugs already traced in this codebase come from this: `PERMISSION_EXEMPT_TOOLS` (`lib/jsonl-watcher.js:14`) excludes `Task`/`Agent`/`AskUserQuestion` from `pendingTools` for a reason specific to a *different* feature (permission-timeout exemption), which incidentally also starves the main session's hot-tracking of the one signal that would keep it hot while a sub-agent runs; and the sub-agent despawn timer (`SUBAGENT_IDLE_MS = 5000`, `lib/jsonl-watcher.js:13`) is a flat line-silence timeout with no awareness of whether a tool is still mid-flight.

A companion project, peon-ping (same GitHub org, same author ecosystem — [PeonPing/peon-ping](https://github.com/PeonPing/peon-ping)), already solved "react to N different coding agents" for its own purpose (choosing a sound to play) via a documented open standard, CESP, and ~20 real per-agent adapters. That prior art is valuable for the *mechanics* of detection (three real families: native hooks, filesystem watching, thin native plugins) but not directly reusable for peon-pet's actual vocabulary — CESP's categories are sound-selection-oriented (`session.start`, `task.complete`, `input.required`, ...) and have no concept of a sub-agent as a distinct, trackable, positioned entity, which is central to what peon-pet renders. peon-pet also already polls peon-ping's own local relay (`127.0.0.1:19998/state`) for remote-session support, but that relay passes through raw, Claude-Code-shaped event strings with no agent-type tag and no CESP normalization — it does not solve the agent-agnostic problem and isn't a shortcut around building this.

Three facts were verified empirically against a real, live Claude Code session during this design's research (not assumed from documentation alone):
1. A hook added to `~/.claude/settings.json` while a session is already running takes effect on the very next tool call — no restart needed.
2. A sub-agent forcibly stopped mid-task **never fires `SubagentStop`** — hooks alone cannot be the sole signal for "this sub-agent is done."
3. (From documentation, cross-checked against the live settings file, which already registers `SubagentStart` but not `SubagentStop`/`PreToolUse`/`PostToolUse`) `PreToolUse`/`PostToolUse` fire for a sub-agent's own tool calls too, tagged with `agent_id`/`agent_type` — giving an authoritative, per-sub-agent "is this one actively using a tool right now" signal that today's file-parsing only inferred.

## Goals

- Generalize "what counts as activity" beyond tool use: plain ongoing response generation (no tool call in flight) should also be able to keep a session hot, not just an outstanding tool call.
- Make the detection mechanism itself agent-agnostic — but without losing any of today's Claude-Code-specific detection capability in the process. The two generic "how" producers (a filesystem watcher, a hook listener) stay genuinely agent-blind: they know how to watch files and receive HTTP payloads, nothing about what any of it *means*. All interpretation — including every bit of Claude Code's own content-parsing that already works today — lives in one per-agent adapter module, unchanged in capability, just re-pointed to emit the common vocabulary instead of Claude-named events directly.
- Build the generic "how" layer now, even though only one agent's adapter (Claude Code) is implemented in this pass — adding a second agent later should mean registering a new watch path/hook tag and writing one new adapter module, not touching the generic producers or `main.js`.
- For Claude Code specifically: run native hooks *and* the full-strength file watcher simultaneously, both feeding the same adapter, which correlates between them (e.g. a file-watch idle-timeout only becomes a real backstop `subagent.stop` if the hook-sourced one never arrived) rather than one being "primary" and the other being cut down to leftover scraps.

## Non-goals

- Building adapters for any agent besides Claude Code in this pass. The "how" layer and common vocabulary are designed to make that cheap later; actually doing it for Codex/Cursor/Amp/etc. is explicitly deferred.
- Depending on, or upgrading, peon-ping's relay. peon-pet's own local adapter layer is independent of whether peon-ping is installed at all.
- Adopting CESP as peon-pet's vocabulary. peon-pet's vocabulary is sized to its own needs (animation triggers, hot/warm/cold, a positioned sub-agent roster) and is allowed to diverge from CESP's sound-selection-oriented categories.
- Changing `renderer/app.mjs`'s consumption of hot/warm/cold or its animation triggers — this design only changes how those booleans/triggers get produced, not what the renderer does with them.

## Anti-goals

- A sub-agent or session that silently never resolves because the one signal it depends on (a hook) never arrives. Every piece of state this design produces must have a bounded path to resolution even if the "normal" signal for it never comes.
- Reintroducing the `PERMISSION_EXEMPT_TOOLS`-style bug: one concern's fix (permission-timeout exemption) silently breaking an unrelated concern's signal (activity tracking) because they shared one data structure. The common-vocabulary layer must keep these separable.
- Clobbering the user's or peon-ping's existing hook registrations in `~/.claude/settings.json` when peon-pet installs its own.
- Deleting or narrowing any of today's working Claude-Code-specific content-parsing (`_handleSystem`/`_handleAssistant`/`_handleUser`/`_handleProgress` in `lib/jsonl-watcher.js`) just because native hooks *also* now cover some of the same ground. Hooks add a second, often-better signal for some events; they don't retire the file-based detection of those same events. An earlier draft of this design got this backwards — treating hooks as "primary" and file-watching as reduced to three backstop duties — and that bias is explicitly rejected (see Approaches Considered).

## Constraints

- `~/.claude/settings.json`'s `hooks` object is shared with other tools (confirmed live: peon-ping already registers 8 events there). Installing peon-pet's own hooks must merge into existing per-event arrays, never overwrite another tool's entry.
- Claude Code's hook events, confirmed from documentation: `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `SubagentStart`, `SubagentStop`, `Notification`, `PermissionRequest`, `PreCompact`, plus a long tail (`PostToolBatch`, `PermissionDenied`, `StopFailure`, `Interrupt`, and others) not needed here.
- `SubagentStart`/`SubagentStop`/`PreToolUse`/`PostToolUse` inside a sub-agent all carry `agent_id` (and `agent_type`); there is no documented `parent_tool_use_id` field — do not design around one.
- No `SubagentActivity`-equivalent event exists, and no hook reports plain assistant text/thinking generation. Any "still actively generating text" signal has to come from file-watching, not hooks.
- A sub-agent transcript file lives at `~/.claude/projects/<project>/<session-id>/subagents/agent-<agentId>.jsonl` — this is the file a backstop/continuous-activity watcher would watch, keyed by the same `agent_id` hooks provide, so the two signal sources can be correlated per sub-agent rather than treated as separate trackers.

## Approaches considered

1. **Status quo: pure file-watching, Claude-Code-hardcoded.** Already shown to have the `PERMISSION_EXEMPT_TOOLS` conflation bug and the flat-timeout sub-agent despawn bug (both already fixed ad hoc in earlier work this session, but the underlying architecture — infer everything by parsing lines — is what produced them). Rejected as the long-term shape: no seam for other agents, and structurally prone to exactly this class of bug (inferring state from text instead of receiving it as structured data).
2. **Pure native hooks, no file-watching at all.** Rejected: fails on all three confirmed gaps — can't discover already-running sessions (hooks only fire going forward from registration), can't detect a killed sub-agent's completion (empirically confirmed `SubagentStop` never fires), can't sense tool-free text generation (no hook for it).
3. **Hooks as primary signal, file-watching narrowed to three backstop duties, both mapped by their own producer directly into the common vocabulary.** An earlier draft of this design. Rejected on review: it treated today's full, working, Claude-Code-specific file-content parsing as disposable just because hooks also cover some of the same events, and it had each generic producer doing its own agent-specific mapping — which isn't actually generic at all, just two different places doing the same hardcoding.
4. **Fully generic producers, a dedicated per-agent adapter module that owns all interpretation, direct dispatch from producer to adapter (no broadcast-and-filter), one shared event bus between adapters and `main.js`.** Adopted. The filesystem watcher and hook listener stay genuinely agent-blind — they don't know what a `tool_use` is, only how to watch a path or receive a POST. Ownership is established once, at configuration time (an adapter registers its own watch path and owns its own hook script), so a producer that detects a change already knows which single adapter to call — no runtime filtering needed. All of today's Claude Code detection logic (hook mapping and file-content parsing alike) lives together in one `ClaudeCodeAdapter` module, unchanged in capability, and a future agent is purely additive: a new watch registration, a new hook tag, one new adapter module.

## The design, as decided

### Common vocabulary (peon-pet's own, not CESP)

A small, fixed set of internal event types, each optionally carrying an `agentId` (present for sub-agent-scoped events, absent for the main session):

| Event | Meaning | Drives |
|---|---|---|
| `session.start` | New session began | waking animation |
| `session.end` | Session ended | tracker cleanup |
| `prompt.submit` | User sent a new message | typing animation, resets to hot |
| `turn.end` | Assistant finished responding | celebrate animation |
| `tool.start` / `tool.end` | A tool call began/finished (tagged `agentId` if inside a sub-agent) | keeps hot while in flight, per-session or per-sub-agent |
| `tool.failed` | A tool call errored | annoyed animation |
| `permission.required` | Waiting on user input/permission | alarmed animation |
| `compact.start` | Context compaction beginning | alarmed animation |
| `subagent.start` / `subagent.stop` | A sub-agent began/authoritatively finished (tagged `agentId`/`agentType`) | spawn/despawn sub-agent window |
| `activity.seen` | A tool-free "still working" pulse | keeps hot without a tool call in flight |
| `state.sync` | Startup catch-up for a session/sub-agent that already existed | registers existing state, no animation |

Every event this design produces — whether its adapter learned about it from a hook or from a file — is one of these twelve types. `main.js` never sees a Claude-Code-named event, and never needs to know which producer an adapter used to learn about it.

### Architecture: generic producers, direct dispatch, adapter-owned interpretation, one bus to `main.js`

```
Generic file watcher ──(direct callback, config supplied by the adapter at registration)──┐
                                                                                             ├──> ClaudeCodeAdapter ──> Event Bus ──> main.js
Generic hook listener ──(looks up the adapter registered for the payload's agent tag)──────┘
```

**Generic file watcher** — knows how to watch a directory/glob, read new content incrementally (today's offset-tracking, dual `fs.watch`+poll mechanism), manage a per-file idle timer, and distinguish startup-scan from live-watch. It does not parse file content at all. An adapter registers a watch with its own root/glob/idle-timeout and its own callback; when the watcher detects a change on that path, it calls that callback directly — there is exactly one owner per watched path, decided at registration, not worked out per-event.

**Generic hook listener** — a small local-only HTTP server. A hook script POSTs a payload tagged with which agent it's from (e.g. `{ agent: 'claude-code', payload: {...} }`); the listener does a single lookup (`registeredAdapters[tag]`) and calls that one adapter's hook-handling method directly. It does not interpret the payload itself, and it never broadcasts to adapters that don't own the tag.

**A third installation pattern, not a third producer module.** peon-ping's own prior art splits into three families, not two: native hooks, filesystem watching, and *thin native plugins* — code installed directly into an agent's own plugin/extension API (OpenCode's and Kilo's TypeScript plugins, oh-my-pi's `ExtensionAPI` subscriber), running inside that agent's process rather than being invoked externally or inferred from disk. For peon-pet specifically, this doesn't need its own generic producer: a plugin running inside, say, OpenCode's process still has to cross a process boundary to reach peon-pet's own long-running Electron app, and the natural way to do that is the exact same transport a hook script already uses — POST a tagged payload to the generic hook listener above. The only real difference between "native hook" and "native plugin" is *where the glue code lives and how it's invoked* (a short-lived process spawned per event, versus a long-running in-process subscriber that POSTs on each event it observes) — not the transport, and not anything the generic listener needs to know about. So a future plugin-API agent's adapter would ship a small plugin file (in whatever language/shape that agent's plugin system expects) instead of a hook script, but would still register under the hook listener's tag-dispatch table exactly like Claude Code does. Filesystem watching remains the one genuinely distinct family — pull-based, initiated by peon-pet, requiring no glue code installed into the target agent at all.

**`ClaudeCodeAdapter`** — one module owning everything Claude-Code-specific:
- The **full, unchanged** content-parsing logic that exists today in `lib/jsonl-watcher.js` (`_handleSystem`'s `turn_duration` detection, `_handleAssistant`'s tool-use/text tracking, `_handleUser`'s tool-result/failure tracking, `_handleProgress`'s foreground-subagent detection) — re-pointed to emit the common vocabulary instead of Claude-named events, not reduced in capability.
- The native-hook payload mapping (the table below), replacing the old `PERMISSION_EXEMPT_TOOLS`-based inference entirely: a `Task` call's own `SubagentStart`/`Stop` pair is the sub-agent signal now, and `PreToolUse`/`PostToolUse` tag sub-agent tool calls with `agentId` directly — there's nothing left to exempt from a shared set, because the two concerns (hot-tracking vs. permission-timeout) were never actually the same thing and the new design doesn't force them through one data structure.
- **Correlation between its two input sources**: both hook-sourced and file-sourced signals for the same sub-agent flow into this one adapter, so it (not `main.js`, not the watcher) decides whether a file-watch idle-timeout firing for a given `agentId` is a real backstop (no hook-sourced `subagent.stop` arrived) or a no-op (one already did).
- Emits fully-converted common-vocabulary events onto the shared bus.

Both the hook path and the file-watching path run **simultaneously** for Claude Code — not one "primary" and one "backstop-only." Hooks add a faster/more authoritative signal for several events; the file watcher keeps providing everything it already provides today (now expressed as common-vocabulary events), plus the two things confirmed hooks can't do at all: `activity.seen` pulses during tool-free generation, and the completion backstop for a sub-agent that never fires `SubagentStop`.

**Mapping table** (native Claude Code hook event → common vocabulary, payload fields confirmed during design):

| Native `hook_event_name` | Common event |
|---|---|
| `SessionStart` | `session.start` |
| `SessionEnd` | `session.end` |
| `UserPromptSubmit` | `prompt.submit` |
| `Stop` | `turn.end` |
| `PreToolUse` | `tool.start` (+ `agentId` from `agent_id` if present) |
| `PostToolUse` | `tool.end` (+ `agentId` if present) |
| `PostToolUseFailure` | `tool.failed` (+ `agentId` if present) |
| `SubagentStart` | `subagent.start` (`agentId`/`agentType` from `agent_id`/`agent_type`) |
| `SubagentStop` | `subagent.stop` (`agentId`/`agentType`) |
| `Notification` / `PermissionRequest` | `permission.required` |
| `PreCompact` | `compact.start` |

**Event bus (adapters → `main.js`)** — a plain in-process `EventEmitter`. This is the one place a literal shared channel exists in this design; it's deliberately simple (no persistence, no replay) since the volume involved will never approach needing real queue semantics. A future second adapter emits onto this same bus — `main.js` subscribes once, regardless of how many agents are active.

**Where this sits relative to today's code:** `lib/jsonl-watcher.js`'s generic plumbing (file discovery, incremental read, idle timers, startup-vs-live) becomes the generic file watcher; its content-parsing methods move into `ClaudeCodeAdapter`, unchanged in logic, re-pointed to the common vocabulary. The hook script Claude Code invokes stays deliberately dumb — read stdin, tag it `agent: 'claude-code'`, POST raw and unconverted, exit 0 — so all interpretation happens inside the long-running adapter, where it's a normal, testable function, not inside a short-lived process that must never be allowed to crash Claude Code's own hook pipeline.

## Review Focus (for the implementation plan to pin tests to)

- **A sub-agent is killed/crashes**: `subagent.stop` must still eventually fire (via the file-watcher's idle-timeout, correlated inside `ClaudeCodeAdapter` against whether a hook-sourced stop already arrived), on a bounded timeout — not hang forever waiting for a hook that confirmed-empirically never comes.
- **A session already running before peon-pet starts** (or before its hooks are registered): must be discovered via the watcher's startup scan (`state.sync`), not silently invisible until its next hook-visible event.
- **A long, tool-free text response**: the session must stay hot via `activity.seen` pulses from the still-running file watcher, not cool down mid-turn just because no tool call is in flight.
- **Installing peon-pet's hooks must not remove or reorder peon-ping's (or any other tool's) existing entries** in `~/.claude/settings.json` — verify the merge is additive per-event-array, not a wholesale overwrite.
- **A sub-agent's own tool-call activity must be attributable to that specific sub-agent, not conflated with the main session's** — verify `agentId` tagging is threaded through `tool.start`/`tool.end` correctly for sub-agent-originated tool calls versus the main session's own.
- **The generic file watcher and hook listener must stay genuinely agent-blind** — a test proving neither has any Claude-Code-specific knowledge (e.g. constructing each with a fake, non-Claude config/tag and confirming it behaves identically) guards against the bias this design corrected once already from creeping back in during implementation.
- **A hook-sourced and a file-sourced signal for the same real event must not double-fire a one-shot action** — e.g. a `subagent.stop` arriving via hook, followed later by the file watcher's own idle-timeout for the same `agentId`, must not despawn an already-despawned sub-agent window a second time.

## What's left to the builder

- Exact shape of the generic file watcher's registration API (what an adapter passes at registration: root, glob, idle-timeout, callback) and the generic hook listener's registration API (agent tag → handler) — this design fixes the *principle* (direct dispatch, no broadcast) but not the literal function signatures.
- The exact idle-timeout value(s) `ClaudeCodeAdapter` configures the file watcher with (today's flat 5s sub-agent timer is known-wrong; a replacement value needs picking, informed by how `tool.start`/`tool.end` already bound most of the "legitimately silent" duration for the backstop case specifically, versus whatever cadence makes sense for `activity.seen` pulsing).
- Safe, idempotent merge logic for writing peon-pet's hook entries into `~/.claude/settings.json` (per-event array append, dedupe on re-install, uninstall path).
- Whether the watcher's startup scan should also re-run on a config/hook-registration change, or only ever at process start.
- Whether `ClaudeCodeAdapter`'s file-parsing and hook-mapping responsibilities should be two sub-modules composed together internally, or one flat module — both satisfy "one adapter owns all Claude-Code-specific interpretation"; this is purely an internal organization choice.
