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
  Notification: 'permission.required',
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
 * `agentId` (and vice versa) — see `_recentRealStops`.
 */
class ClaudeCodeAdapter extends EventEmitter {
  constructor({ fsWatcher, hookListener, projectsDir = PROJECTS_DIR } = {}) {
    super();

    // filePath -> per-file processing state, for main session files only
    // (line-buffering, cwd, foreground-subagent tracking). Sub-agent
    // files need no interpreted state of their own — see
    // `_knownSubagentFiles` below.
    this._fileStates = new Map();

    // filePath -> presence only, for detecting a sub-agent file's first
    // sight (to emit subagent.start/state.sync exactly once).
    this._knownSubagentFiles = new Set();

    // agentIds for which a *real* subagent.stop (hook-sourced, or the
    // idle-timeout backstop itself) has already been emitted. Whichever
    // of {hook-sourced SubagentStop, file-watch idle-timeout} happens
    // first for a given agentId records it here; the other, when it
    // later checks, finds it and skips — so the two sources never both
    // fire a subagent.stop for the same sub-agent, in either order.
    this._recentRealStops = new Set();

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
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      onNewContent: this._onSessionNewContent,
      onIdle: this._onSessionIdle,
    });
    fsWatcher.watch({
      root: projectsDir,
      glob: SUBAGENT_GLOB,
      idleTimeoutMs: IDLE_TIMEOUT_MS,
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
    this._fileStates.clear();
    this._knownSubagentFiles.clear();
    this._recentRealStops.clear();
  }

  // ── Main session file watch entry points ──────────────────────────────

  _onSessionNewContent(filePath, newText, { isStartup }) {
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

  // A main session file going quiet for IDLE_TIMEOUT_MS is not a real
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

  _onSubagentNewContent(filePath, newText, { isStartup }) {
    const parsed = parseSubagentPath(filePath);
    if (!parsed) return;

    const isFirstSight = !this._knownSubagentFiles.has(filePath);
    if (isFirstSight) {
      this._knownSubagentFiles.add(filePath);
      this._emitEvent(isStartup ? 'state.sync' : 'subagent.start', {
        sessionId: parsed.sessionId,
        agentId: parsed.agentId,
      });
    }

    // No further content interpretation happens for a sub-agent's own
    // file (today's jsonl-watcher.js only ever extracted cwd from it,
    // which has no slot in the common vocabulary and is dropped here —
    // sub-agent events never carry cwd, only the main session's do);
    // any growth at all is itself the "still working" signal.
    if (newText) {
      this._emitEvent('activity.seen', { sessionId: parsed.sessionId, agentId: parsed.agentId });
    }
  }

  // Fires for a sub-agent file after IDLE_TIMEOUT_MS of no new content —
  // this is the real backstop for a sub-agent that crashed/was killed and
  // so never fires a hook-sourced SubagentStop. sessionId/agentId are
  // derived straight from the path (not read back out of tracked state)
  // so this correlates correctly even if the sub-agent's start was
  // learned about purely via a hook, with this adapter never having seen
  // a single byte of the file itself.
  _onSubagentIdle(filePath) {
    this._knownSubagentFiles.delete(filePath);

    const parsed = parseSubagentPath(filePath);
    if (!parsed) return;
    const { sessionId, agentId } = parsed;

    if (this._recentRealStops.has(agentId)) {
      this._recentRealStops.delete(agentId); // consumed: a hook-sourced stop already covered this one
      return;
    }

    this._recentRealStops.add(agentId);
    this._emitEvent('subagent.stop', { sessionId, agentId });
  }

  // ── Content-parsing behaviors, ported from lib/jsonl-watcher.js ──────
  // Same conditions, same field access — only the emitted vocabulary and
  // the removal of PERMISSION_EXEMPT_TOOLS/the 7s permission timer differ.

  _handleSystem(record, state) {
    if (record.subtype === 'turn_duration') {
      this._emitEvent('turn.end', { sessionId: state.sessionId });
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
      if (item.is_error) {
        this._emitEvent('tool.failed', { sessionId: state.sessionId, toolUseId: item.tool_use_id });
      }

      if (state.activeSubagentToolIds.has(item.tool_use_id)) {
        state.activeSubagentToolIds.delete(item.tool_use_id);
        this._emitEvent('subagent.stop', { sessionId: state.sessionId, agentId: item.tool_use_id });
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

    if (type === 'subagent.stop' && event.agentId) {
      // Symmetric with `_onSubagentIdle`: if the idle-timeout backstop
      // already emitted a real stop for this agentId, consume that
      // marker and skip — a hook arriving late (after the backstop)
      // must not double-fire a second subagent.stop.
      if (this._recentRealStops.has(event.agentId)) {
        this._recentRealStops.delete(event.agentId);
        return;
      }
      this._recentRealStops.add(event.agentId);
    }

    this.emit('activity-event', event);
  }

  // ── Shared emit helper for the file-watch path ────────────────────────

  _emitEvent(type, fields) {
    this.emit('activity-event', { type, ...fields });
  }
}

function createClaudeCodeAdapter(deps) {
  return new ClaudeCodeAdapter(deps);
}

module.exports = { createClaudeCodeAdapter, ClaudeCodeAdapter };
