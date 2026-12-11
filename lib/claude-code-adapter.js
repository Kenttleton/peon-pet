'use strict';

const path = require('path');
const os = require('os');
const EventEmitter = require('events');

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

// Two separate globs, not one shared `**/*.jsonl` — see the constructor's
// comment for why idle-teardown must never be able to reach a main
// session file, which this structurally guarantees: a file only ever
// reaches `_onSessionIdle`/`_onSubagentIdle` via the registration whose
// glob it actually matched.
const SESSION_GLOB = '*/*.jsonl'; // <project>/<session-id>.jsonl — exactly two segments
const SUBAGENT_GLOB = '*/*/subagents/*.jsonl'; // <project>/<session-id>/subagents/agent-<agentId>.jsonl — exactly four

// Idle window before a background sub-agent file with no new content is
// treated as finished (the crashed/killed-sub-agent backstop — load-
// bearing, since that case never fires a hook-sourced SubagentStop).
// Reused for the session registration too, but it has no real
// consequence there: `_onSessionIdle` is a deliberate no-op (see below),
// so the value only bounds how often fs-activity-watcher's own internal
// teardown/re-registration churns for an ordinarily-quiet session file,
// not anything this adapter acts on.
const IDLE_TIMEOUT_MS = 5000;

// Startup-scan staleness cutoff (passed to fs-activity-watcher as
// `startupMaxAgeMs`): a transcript not modified within this window when the
// app starts is history, not a live session — it's tracked from its current
// end-of-file instead of being replayed from byte 0. Same 10 minutes as the
// old lib/jsonl-watcher.js's SESSION_PRUNE_MS.
const STARTUP_MAX_AGE_MS = 10 * 60 * 1000;

// Upper bound on how long a sub-agent whose file has gone quiet can still be
// considered "busy" because it has an outstanding (started, never-finished)
// tool call. Without a bound, a sub-agent killed mid-tool-call would never
// get its backstop stop. 5 minutes: comfortably past Claude Code's default
// 2-minute Bash timeout (and most real tool calls), well under main.js's
// 10-minute SUB_AGENT_TTL_MS sweep so this backstop still resolves first.
const SUBAGENT_MAX_BUSY_MS = 5 * 60 * 1000;

// After a sub-agent is marked stopped, file-sourced activity arriving within
// this grace window is treated as the stopped sub-agent's trailing writes
// (e.g. its transcript's last lines landing just after a hook-sourced
// SubagentStop), not as the sub-agent coming back to life.
const STOP_GRACE_MS = 3000;

// How long a one-shot event (turn.end, tool.failed, permission.required)
// reported by one signal source suppresses the same logical event arriving
// from the other source. Permission gets a longer window because Claude
// Code's permission_prompt Notification only fires once the user has been
// away ~6s+ (each keystroke defers it) after the immediate PermissionRequest.
const CROSS_SOURCE_DEDUPE_MS = 10 * 1000;
const PERMISSION_DEDUPE_MS = 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Native Claude Code hook_event_name -> common-vocabulary event type.
// Anything not listed here produces no event at all.
const HOOK_EVENT_MAP = {
  SessionStart: 'session.start',
  SessionEnd: 'session.end',
  UserPromptSubmit: 'prompt.submit',
  Stop: 'turn.end',
  PreToolUse: 'tool.start',
  PostToolUse: 'tool.end',
  PostToolUseFailure: 'tool.failed',
  SubagentStart: 'subagent.start',
  SubagentStop: 'subagent.stop',
  Notification: 'permission.required', // only for notification_type 'permission_prompt' — see _onHookEvent
  PermissionRequest: 'permission.required',
  PreCompact: 'compact.start',
};

const TOOL_EVENT_TYPES = new Set(['tool.start', 'tool.end', 'tool.failed']);
const SUBAGENT_EVENT_TYPES = new Set(['subagent.start', 'subagent.stop']);

/**
 * Parses a path matched by `SESSION_GLOB`: `<project>/<session-id>.jsonl`.
 * Returns `null` if the basename isn't a UUID (defensive; the glob should
 * already guarantee the shape, this guards against anything odd slipping
 * through a mocked/unusual fs watcher).
 */
function parseSessionPath(filePath) {
  const base = path.basename(filePath, '.jsonl');
  return UUID_RE.test(base) ? { sessionId: base } : null;
}

/**
 * Parses a path matched by `SUBAGENT_GLOB`:
 * `<project>/<session-id>/subagents/agent-<agentId>.jsonl`. Returns `null`
 * for anything that doesn't fit (same defensive reasoning as above).
 *
 * The `agentId` extracted here is deliberately the raw value embedded in
 * the filename, with no prefix — per the design, this must be the exact
 * same `agent_id` a native hook reports for that sub-agent, so the two
 * signal sources can be correlated by identity.
 */
function parseSubagentPath(filePath) {
  const base = path.basename(filePath, '.jsonl');
  const dir = path.dirname(filePath);
  if (path.basename(dir) !== 'subagents' || !base.startsWith('agent-')) return null;

  const agentId = base.slice('agent-'.length);
  const sessionId = path.basename(path.dirname(dir));
  if (!agentId || !UUID_RE.test(sessionId)) return null;

  return { sessionId, agentId };
}

/**
 * The one module that knows what Claude Code's hook payloads and `.jsonl`
 * transcript content mean. Everything outside this module only ever sees
 * common-vocabulary events (see lib/activity-events.js) on the
 * 'activity-event' channel — never a Claude-named event, never raw file
 * or hook-payload shapes.
 *
 * Two independent signal sources feed this one adapter, simultaneously:
 *   - the generic file watcher (lib/fs-activity-watcher.js), watching
 *     `~/.claude/projects/` via two separate registrations (main session
 *     files, background sub-agent files) and handing back raw new text
 *     per file plus an idle notification — this module does all the
 *     Claude-specific interpretation of that text (ported unchanged in
 *     substance from lib/jsonl-watcher.js's _handleSystem/_handleAssistant/
 *     _handleUser/_handleProgress).
 *   - the generic hook listener (lib/hook-listener.js), handing back raw
 *     native hook payloads for the 'claude-code' tag via `_onHookEvent`.
 *
 * The two sources are correlated for sub-agent completion specifically:
 * a background sub-agent's file going idle only becomes a real backstop
 * `subagent.stop` if a hook-sourced one didn't already arrive for that
 * `agentId` (and vice versa) — see `_subagentStatus`. One-shot events both
 * sources can report (turn.end, tool.failed, permission.required) are
 * likewise deduplicated across sources — see `_passesCrossSourceDedupe`.
 */
class ClaudeCodeAdapter extends EventEmitter {
  constructor({
    fsWatcher,
    hookListener,
    projectsDir = PROJECTS_DIR,
    // Overridable for tests only; production uses the module defaults.
    idleTimeoutMs = IDLE_TIMEOUT_MS,
    subagentMaxBusyMs = SUBAGENT_MAX_BUSY_MS,
  } = {}) {
    super();
    this._idleTimeoutMs = idleTimeoutMs;
    this._subagentMaxBusyMs = subagentMaxBusyMs;

    // filePath -> per-file processing state, for main session files only
    // (line-buffering, cwd, foreground-subagent tracking). Sub-agent
    // files keep only minimal state of their own — see
    // `_knownSubagentFiles` below. No pruning: with the startup age filter
    // (STARTUP_MAX_AGE_MS) an entry only ever exists for a session file
    // that actually produced content during this process's lifetime.
    this._fileStates = new Map();

    // filePath -> { lineBuffer, lastContentAt } for background sub-agent
    // files currently considered live. Presence is what detects a file's
    // first sight (to emit subagent.start/state.sync exactly once); the
    // line buffer lets this adapter read the sub-agent's own tool_use/
    // tool_result records for in-flight tool tracking (see
    // `_subagentInFlight`). Removed when the sub-agent is actually stopped.
    this._knownSubagentFiles = new Map();

    // agentId -> { status: 'live' | 'stopped', at }. A lasting per-sub-agent
    // marker — never reset merely by being checked. subagent.stop is only
    // ever emitted on a live/unknown -> stopped transition, so neither the
    // hook-sourced SubagentStop nor the file-watch idle backstop (nor a
    // repeat of either) can fire a second stop for the same sub-agent, in
    // any order. It flips back to 'live' on subagent.start, or on activity
    // arriving after STOP_GRACE_MS (a sub-agent genuinely resuming work).
    this._subagentStatus = new Map();

    // agentId -> timestamp of the most recent agent_progress record seen
    // for it in the PARENT session's transcript (_handleProgress). This is
    // the sub-agent's equivalent of main.js's lastSessionSignalAt: a signal
    // the parent is still actively working the sub-agent even when the
    // sub-agent's own file (which _subagentInFlight/lastContentAt track)
    // has gone quiet — e.g. while it composes a long tool-less reply.
    // Consulted by _checkSubagentIdle as a second, independent "still
    // busy" signal alongside an outstanding tool call, bounded by the same
    // _subagentMaxBusyMs ceiling either way.
    this._subagentProgressAt = new Map();

    // agentId -> Set<toolUseId> of the sub-agent's outstanding tool calls,
    // fed by both hook-sourced PreToolUse/PostToolUse(Failure) tagged with
    // agent_id and the sub-agent file's own tool_use/tool_result records
    // (same ids either way, so the two sources naturally dedupe). Consulted
    // when the sub-agent's file goes idle: a sub-agent mid-tool-call is
    // busy, not finished.
    this._subagentInFlight = new Map();

    // agentId -> timeout handle for a deferred idle re-check (the file went
    // quiet while the sub-agent still had in-flight tools).
    this._idleRechecks = new Map();

    // dedupe key -> { source, at, windowMs } — see `_passesCrossSourceDedupe`.
    this._oneShotClaims = new Map();

    // Set (synchronously, for the duration of one onNewContent call) only
    // while a startup-replay chunk is being processed: the file's mtime.
    // Every event emitted in that window carries it as `timestamp` — see
    // `_withReplayTimestamp`.
    this._replayTimestamp = null;

    this._onSessionNewContent = this._onSessionNewContent.bind(this);
    this._onSessionIdle = this._onSessionIdle.bind(this);
    this._onSubagentNewContent = this._onSubagentNewContent.bind(this);
    this._onSubagentIdle = this._onSubagentIdle.bind(this);
    this._onHookEvent = this._onHookEvent.bind(this);

    // Two separate watch() registrations, not one shared glob covering
    // both file kinds: idle-teardown must never be able to reach a main
    // session file at all. An ordinary multi-second pause between turns
    // is not "this session is done," and treating it as such (via
    // fs-activity-watcher's idle -> teardown -> silent re-registration
    // sequence) would make this adapter forget its own tracked state for
    // that file — its cwd, its tracked foreground sub-agents — and then
    // misfire a duplicate session.start the next time the file grows.
    // Keeping the two file kinds on separate registrations makes "a main
    // session file never goes through idle-teardown logic" a structural
    // guarantee (the glob alone decides which callback a path reaches),
    // not a runtime kind-check inside one shared onIdle. Only sub-agent
    // files have a registration whose onIdle does anything at all.
    fsWatcher.watch({
      root: projectsDir,
      glob: SESSION_GLOB,
      idleTimeoutMs,
      startupMaxAgeMs: STARTUP_MAX_AGE_MS,
      onNewContent: this._onSessionNewContent,
      onIdle: this._onSessionIdle,
    });
    fsWatcher.watch({
      root: projectsDir,
      glob: SUBAGENT_GLOB,
      idleTimeoutMs,
      startupMaxAgeMs: STARTUP_MAX_AGE_MS,
      onNewContent: this._onSubagentNewContent,
      onIdle: this._onSubagentIdle,
    });
    hookListener.registerAgent('claude-code', this._onHookEvent);
  }

  // The watch/hook registrations above are already wired up at
  // construction (per this task's interface); fsWatcher/hookListener own
  // their own actual start/stop lifecycles. These exist only for
  // interface parity with today's JsonlWatcher convention and to clear
  // this adapter's own bookkeeping on stop().
  start() {}

  stop() {
    for (const timer of this._idleRechecks.values()) clearTimeout(timer);
    this._idleRechecks.clear();
    this._fileStates.clear();
    this._knownSubagentFiles.clear();
    this._subagentStatus.clear();
    this._subagentInFlight.clear();
    this._oneShotClaims.clear();
  }

  // ── Main session file watch entry points ──────────────────────────────

  _onSessionNewContent(filePath, newText, meta = {}) {
    this._withReplayTimestamp(meta, () => this._processSessionContent(filePath, newText, meta));
  }

  // Startup replay stamps EVERY event it emits with the file's mtime, not
  // just the state.sync discovery event: the replayed content describes what
  // happened up to that mtime, not "now". Without this, main.js would stamp
  // the replayed tool.start/activity.seen/tool.end/turn.end with the current
  // time — overwriting state.sync's correct timestamp moments later, and
  // (for a trailing tool_use with no tool_result, e.g. a session killed
  // mid-tool-call before launch) giving a long-dead session a freshly
  // started in-flight keep-alive window. Live reads (isStartup false) carry
  // no timestamp; main.js uses "now" for those.
  _withReplayTimestamp({ isStartup, mtimeMs } = {}, fn) {
    const prev = this._replayTimestamp;
    this._replayTimestamp = isStartup && typeof mtimeMs === 'number' ? mtimeMs : null;
    try {
      fn();
    } finally {
      this._replayTimestamp = prev;
    }
  }

  _processSessionContent(filePath, newText, { isStartup } = {}) {
    const parsed = parseSessionPath(filePath);
    if (!parsed) return;

    const isFirstSight = !this._fileStates.has(filePath);
    if (isFirstSight) {
      this._fileStates.set(filePath, {
        sessionId: parsed.sessionId,
        lineBuffer: '',
        activeSubagentToolIds: new Set(),
        cwd: null,
      });
    }
    const state = this._fileStates.get(filePath);

    const records = [];
    for (const rawLine of this._splitLines(state, newText)) {
      if (!rawLine.trim()) continue;
      try {
        records.push(JSON.parse(rawLine));
      } catch {
        // malformed line: silently skipped, same as today
      }
    }

    // Extract cwd from the first record (in file order) that has it —
    // same extraction logic as old jsonl-watcher.js's "first record that
    // has it" — surfaced on the one-shot discovery event itself (there is
    // no later cwd-only event in the common vocabulary, so a session
    // whose first-seen chunk doesn't yet contain cwd simply won't have it
    // on this event).
    if (isFirstSight) {
      if (!state.cwd) {
        const withCwd = records.find((r) => r && typeof r.cwd === 'string');
        if (withCwd) state.cwd = withCwd.cwd;
      }
      const fields = { sessionId: parsed.sessionId };
      if (state.cwd) fields.cwd = state.cwd;
      // A startup catch-up reports when the session was really last active
      // (the file's mtime, attached by _emitEvent via _replayTimestamp), not
      // "now" — so a session idle for minutes before the app started doesn't
      // show up as hot.
      this._emitEvent(isStartup ? 'state.sync' : 'session.start', fields);
    }

    for (const record of records) {
      if (!state.cwd && typeof record.cwd === 'string') state.cwd = record.cwd;

      switch (record.type) {
        case 'system':
          this._handleSystem(record, state);
          break;
        case 'assistant':
          this._handleAssistant(record, state);
          break;
        case 'user':
          this._handleUser(record, state);
          break;
        case 'progress':
          this._handleProgress(record, state);
          break;
      }
    }
  }

  // A main session file going quiet for the idle timeout is not a real
  // signal — deliberately a no-op. fs-activity-watcher tears down and
  // silently re-registers an idle file internally regardless of what this
  // callback does (no data loss there — it remembers the read offset),
  // but this adapter's own per-file state (`_fileStates`) must survive
  // that churn untouched, or the next time the file grows it would look
  // like a brand-new session (losing cwd, foreground-subagent tracking,
  // and firing a spurious duplicate session.start).
  _onSessionIdle(_filePath) {}

  _splitLines(state, newText) {
    const text = state.lineBuffer + newText;
    const pieces = text.split('\n');
    state.lineBuffer = pieces.pop() || '';
    return pieces;
  }

  // ── Background sub-agent file watch entry points ──────────────────────

  _onSubagentNewContent(filePath, newText, meta = {}) {
    this._withReplayTimestamp(meta, () => this._processSubagentContent(filePath, newText, meta));
  }

  _processSubagentContent(filePath, newText, { isStartup } = {}) {
    const parsed = parseSubagentPath(filePath);
    if (!parsed) return;
    const { sessionId, agentId } = parsed;
    const now = Date.now();

    // Trailing writes from a sub-agent that was just stopped (e.g. its last
    // transcript lines landing right after a hook-sourced SubagentStop) are
    // not the sub-agent coming back — swallow them entirely rather than
    // re-announcing (and respawning a window for) a finished sub-agent.
    const status = this._subagentStatus.get(agentId);
    if (status && status.status === 'stopped' && now - status.at < STOP_GRACE_MS) return;

    this._cancelIdleRecheck(agentId);

    // For a startup replay, "when this content was written" is the file's
    // mtime, not now — so a sub-agent that died mid-tool-call minutes before
    // launch has its SUBAGENT_MAX_BUSY_MS bound measured from when it really
    // went quiet, instead of being granted a fresh busy window.
    const contentAt = this._replayTimestamp !== null ? this._replayTimestamp : now;

    let fileState = this._knownSubagentFiles.get(filePath);
    if (!fileState) {
      fileState = { lineBuffer: '', lastContentAt: contentAt };
      this._knownSubagentFiles.set(filePath, fileState);
      this._emitEvent(isStartup ? 'state.sync' : 'subagent.start', { sessionId, agentId });
    }
    fileState.lastContentAt = contentAt;
    this._markSubagentLive(agentId);
    this._trackSubagentToolsFromText(agentId, fileState, newText);

    // No further content interpretation happens for a sub-agent's own
    // file beyond in-flight tool tracking (today's jsonl-watcher.js only
    // ever extracted cwd from it, which has no slot in the common
    // vocabulary and is dropped here — sub-agent events never carry cwd,
    // only the main session's do); any growth at all is itself the "still
    // working" signal.
    if (newText) {
      this._emitEvent('activity.seen', { sessionId, agentId });
    }
  }

  // Reads the sub-agent's own transcript records for tool_use ids (assistant)
  // and tool_result ids (user) — the same ids hooks report — so in-flight
  // tracking works even when hooks aren't installed.
  _trackSubagentToolsFromText(agentId, fileState, newText) {
    if (!newText) return;
    const text = fileState.lineBuffer + newText;
    const pieces = text.split('\n');
    fileState.lineBuffer = pieces.pop() || '';
    for (const rawLine of pieces) {
      if (!rawLine.trim()) continue;
      let record;
      try { record = JSON.parse(rawLine); } catch { continue; }
      const content = record && record.message && record.message.content;
      if (!Array.isArray(content)) continue;
      for (const item of content) {
        if (!item) continue;
        if (record.type === 'assistant' && item.type === 'tool_use' && typeof item.id === 'string') {
          this._addSubagentInFlight(agentId, item.id);
        } else if (record.type === 'user' && item.type === 'tool_result' && typeof item.tool_use_id === 'string') {
          this._removeSubagentInFlight(agentId, item.tool_use_id);
        }
      }
    }
  }

  _addSubagentInFlight(agentId, toolUseId) {
    let set = this._subagentInFlight.get(agentId);
    if (!set) { set = new Set(); this._subagentInFlight.set(agentId, set); }
    set.add(toolUseId);
  }

  _removeSubagentInFlight(agentId, toolUseId) {
    const set = this._subagentInFlight.get(agentId);
    if (!set) return;
    set.delete(toolUseId);
    if (set.size === 0) this._subagentInFlight.delete(agentId);
  }

  // Fires for a sub-agent file after the idle timeout of no new content —
  // this is the real backstop for a sub-agent that crashed/was killed and
  // so never fires a hook-sourced SubagentStop. sessionId/agentId are
  // derived straight from the path (not read back out of tracked state)
  // so this correlates correctly even if the sub-agent's start was
  // learned about purely via a hook, with this adapter never having seen
  // a single byte of the file itself.
  //
  // A sub-agent with an outstanding tool call is legitimately silent (its
  // transcript gets nothing until the tool returns), so it isn't stopped
  // yet — a re-check is scheduled instead, until either its tools resolve
  // or SUBAGENT_MAX_BUSY_MS has passed since its file last grew.
  _onSubagentIdle(filePath) {
    const parsed = parseSubagentPath(filePath);
    if (!parsed) return;
    this._checkSubagentIdle(filePath, parsed.sessionId, parsed.agentId);
  }

  _checkSubagentIdle(filePath, sessionId, agentId) {
    this._idleRechecks.delete(agentId);
    const now = Date.now();
    const fileState = this._knownSubagentFiles.get(filePath);
    const inFlight = this._subagentInFlight.get(agentId);
    const lastContentAt = fileState ? fileState.lastContentAt : 0;
    const toolBusy = inFlight && inFlight.size > 0 && now - lastContentAt < this._subagentMaxBusyMs;

    // Mirrors the main session's own protection for a long tool-less reply
    // (activity.seen keeping its dot hot — see main.js's markSessionActive):
    // a sub-agent generating a long reply has no outstanding tool either,
    // but Claude Code still reports it via periodic agent_progress records
    // in the parent session's transcript (_handleProgress), which this
    // adapter captured into _subagentProgressAt but, before this fix, never
    // consulted here — so the file-idle backstop could declare a
    // still-working sub-agent finished the moment its own file paused,
    // even while the parent was actively reporting it still running.
    const progressAt = this._subagentProgressAt.get(agentId) || 0;
    const signalBusy = now - progressAt < this._subagentMaxBusyMs;
    const busy = toolBusy || signalBusy;

    if (busy) {
      const timer = setTimeout(() => this._checkSubagentIdle(filePath, sessionId, agentId), this._idleTimeoutMs);
      if (timer.unref) timer.unref();
      this._idleRechecks.set(agentId, timer);
      return;
    }

    this._knownSubagentFiles.delete(filePath);
    this._emitSubagentStop({ sessionId, agentId });
  }

  _cancelIdleRecheck(agentId) {
    const timer = this._idleRechecks.get(agentId);
    if (timer) clearTimeout(timer);
    this._idleRechecks.delete(agentId);
  }

  _markSubagentLive(agentId) {
    this._subagentStatus.set(agentId, { status: 'live', at: Date.now() });
  }

  // The single gate every subagent.stop goes through (hook-sourced, idle
  // backstop, foreground tool_result). Emits only on a transition into
  // 'stopped'; a sub-agent already stopped stays silent no matter how many
  // more stop signals arrive. Returns whether it emitted.
  _emitSubagentStop(event) {
    const { agentId } = event;
    const status = this._subagentStatus.get(agentId);
    if (status && status.status === 'stopped') return false;
    this._subagentStatus.set(agentId, { status: 'stopped', at: Date.now() });
    this._subagentInFlight.delete(agentId);
    this._subagentProgressAt.delete(agentId);
    this._cancelIdleRecheck(agentId);
    // Forget the file's first-sight marker too (whichever source stopped
    // it), so if this sub-agent's file genuinely resumes later it's
    // re-announced with subagent.start rather than silently continuing.
    for (const filePath of this._knownSubagentFiles.keys()) {
      const parsed = parseSubagentPath(filePath);
      if (parsed && parsed.agentId === agentId) this._knownSubagentFiles.delete(filePath);
    }
    this.emit('activity-event', this._stamp({ type: 'subagent.stop', ...event }));
    return true;
  }

  // Cross-source dedupe for one-shot events both signal sources can report
  // for the same real occurrence (e.g. a Stop hook and the transcript's own
  // turn_duration record). The first arrival claims `key`; a matching event
  // from a DIFFERENT source within `windowMs` is suppressed (consuming the
  // claim). A repeat from the SAME source is never suppressed — that's a
  // genuinely new occurrence (e.g. two turns ending, file-only).
  _passesCrossSourceDedupe(key, source, windowMs = CROSS_SOURCE_DEDUPE_MS) {
    const now = Date.now();
    for (const [k, claim] of this._oneShotClaims) {
      if (now - claim.at >= claim.windowMs) this._oneShotClaims.delete(k);
    }
    const claim = this._oneShotClaims.get(key);
    if (claim && claim.source !== source) {
      this._oneShotClaims.delete(key);
      return false;
    }
    this._oneShotClaims.set(key, { source, at: now, windowMs });
    return true;
  }

  // ── Content-parsing behaviors, ported from lib/jsonl-watcher.js ──────
  // Same conditions, same field access — only the emitted vocabulary and
  // the removal of PERMISSION_EXEMPT_TOOLS/the 7s permission timer differ.

  _handleSystem(record, state) {
    if (record.subtype === 'turn_duration') {
      if (this._passesCrossSourceDedupe(`turn.end:${state.sessionId}`, 'file')) {
        this._emitEvent('turn.end', { sessionId: state.sessionId });
      }
    }
  }

  _handleAssistant(record, state) {
    const content = record.message?.content;
    if (!Array.isArray(content)) return;

    const toolUses = content.filter((c) => c.type === 'tool_use');
    const hasText = content.some((c) => c.type === 'text' && c.text?.trim());

    for (const tool of toolUses) {
      this._emitEvent('tool.start', { sessionId: state.sessionId, toolUseId: tool.id });
    }

    if (toolUses.length === 0 && hasText) {
      this._emitEvent('activity.seen', { sessionId: state.sessionId });
    }
  }

  _handleUser(record, state) {
    const content = record.message?.content;
    if (!Array.isArray(content)) return;

    for (const item of content) {
      if (item.type !== 'tool_result') continue;

      this._emitEvent('tool.end', { sessionId: state.sessionId, toolUseId: item.tool_use_id });
      if (item.is_error && this._passesCrossSourceDedupe(`tool.failed:${item.tool_use_id}`, 'file')) {
        this._emitEvent('tool.failed', { sessionId: state.sessionId, toolUseId: item.tool_use_id });
      }

      if (state.activeSubagentToolIds.has(item.tool_use_id)) {
        state.activeSubagentToolIds.delete(item.tool_use_id);
        this._emitSubagentStop({ sessionId: state.sessionId, agentId: item.tool_use_id });
      }
    }
  }

  _handleProgress(record, state) {
    const data = record.data || {};
    if (data.type !== 'agent_progress') return;

    const agentId = record.parentToolUseID || record.toolUseID;
    if (!agentId) return;

    if (!state.activeSubagentToolIds.has(agentId)) {
      state.activeSubagentToolIds.add(agentId);
      this._emitEvent('subagent.start', { sessionId: state.sessionId, agentId });
    }
    this._markSubagentLive(agentId);
    this._subagentProgressAt.set(agentId, Date.now());
    this._emitEvent('activity.seen', { sessionId: state.sessionId, agentId });
  }

  // ── Native-hook entry point ───────────────────────────────────────────
  // Registered with the hook listener as the 'claude-code' tag's handler.
  // Never throws on a malformed payload — the listener already contains
  // any exception a handler throws, but this logic should be correct on
  // its own terms regardless.

  _onHookEvent(payload) {
    if (!payload || typeof payload !== 'object') return;

    const type = HOOK_EVENT_MAP[payload.hook_event_name];
    if (!type) return;

    const sessionId = payload.session_id;
    if (typeof sessionId !== 'string') return;

    const event = { type, sessionId };

    if (TOOL_EVENT_TYPES.has(type)) {
      if (typeof payload.tool_use_id === 'string') event.toolUseId = payload.tool_use_id;
      if (typeof payload.agent_id === 'string') event.agentId = payload.agent_id;
    } else if (SUBAGENT_EVENT_TYPES.has(type)) {
      if (typeof payload.agent_id === 'string') event.agentId = payload.agent_id;
      if (typeof payload.agent_type === 'string') event.agentType = payload.agent_type;
    }

    if (type === 'permission.required') {
      // Claude Code's Notification hook covers several unrelated things
      // (notification_type: permission_prompt, idle_prompt — "waiting for
      // input" ~60s after a turn — auth_success, elicitation_dialog, ...).
      // Only a permission prompt is a permission.required; and since that
      // same prompt also fires PermissionRequest (immediately; the
      // Notification follows ~6s+ later), the two are deduplicated.
      const source = payload.hook_event_name;
      if (source === 'Notification' && payload.notification_type !== 'permission_prompt') return;
      if (!this._passesCrossSourceDedupe(`permission.required:${sessionId}`, source, PERMISSION_DEDUPE_MS)) return;
    } else if (type === 'turn.end') {
      if (!this._passesCrossSourceDedupe(`turn.end:${sessionId}`, 'hook')) return;
    } else if (type === 'tool.failed' && event.toolUseId) {
      if (!this._passesCrossSourceDedupe(`tool.failed:${event.toolUseId}`, 'hook')) return;
    }

    if (TOOL_EVENT_TYPES.has(type) && event.agentId && event.toolUseId) {
      if (type === 'tool.start') this._addSubagentInFlight(event.agentId, event.toolUseId);
      else this._removeSubagentInFlight(event.agentId, event.toolUseId);
    }

    if (type === 'subagent.stop' && event.agentId) {
      this._emitSubagentStop(event);
      return;
    }
    if (type === 'subagent.start' && event.agentId) this._markSubagentLive(event.agentId);

    this.emit('activity-event', event);
  }

  // ── Shared emit helper for the file-watch path ────────────────────────

  _emitEvent(type, fields) {
    this.emit('activity-event', this._stamp({ type, ...fields }));
  }

  // Attaches the startup-replay timestamp, if one is in effect (see
  // `_withReplayTimestamp`). Only the file-watch path ever runs inside a
  // replay, so hook-sourced events are never stamped.
  _stamp(event) {
    if (this._replayTimestamp !== null && event.timestamp === undefined) event.timestamp = this._replayTimestamp;
    return event;
  }
}

function createClaudeCodeAdapter(deps) {
  return new ClaudeCodeAdapter(deps);
}

module.exports = { createClaudeCodeAdapter, ClaudeCodeAdapter, HOOK_EVENT_MAP };
