'use strict';

const path = require('path');
const os = require('os');
const EventEmitter = require('events');

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const PROJECTS_GLOB = '**/*.jsonl';
// Backstop idle window before a background sub-agent file with no new
// content is treated as finished. Matches today's known-working value
// (SUBAGENT_IDLE_MS in the old lib/jsonl-watcher.js) — this is the one
// registration's idle timeout for every file it watches (main session
// files included), but idle firing for a main session file is a no-op
// below, so the shared value only has real consequences for sub-agent
// files, where it's load-bearing: it's the only way a killed/crashed
// sub-agent (which never fires a hook-sourced SubagentStop) ever resolves.
const SUBAGENT_IDLE_MS = 5000;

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
 * Classifies a watched `.jsonl` path as either:
 *   - a main session transcript: `<project>/<session-id>.jsonl`
 *   - a background sub-agent transcript: `<project>/<session-id>/subagents/agent-<agentId>.jsonl`
 * returning `null` for anything else (ignored, same as today).
 *
 * The sub-agent `agentId` extracted here is deliberately the raw value
 * embedded in the filename, with no prefix — per the design, this must be
 * the exact same `agent_id` a native hook reports for that sub-agent, so
 * the two signal sources can be correlated by identity.
 */
function classifyPath(filePath) {
  const base = path.basename(filePath, '.jsonl');
  const dir = path.dirname(filePath);
  const dirBase = path.basename(dir);

  if (dirBase === 'subagents' && base.startsWith('agent-')) {
    const agentId = base.slice('agent-'.length);
    const sessionId = path.basename(path.dirname(dir));
    if (agentId && UUID_RE.test(sessionId)) {
      return { kind: 'subagent', sessionId, agentId };
    }
    return null;
  }

  if (UUID_RE.test(base)) {
    return { kind: 'session', sessionId: base };
  }

  return null;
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
 *     `~/.claude/projects/**\/*.jsonl` and handing back raw new text per
 *     file plus an idle notification — this module does all the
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
  constructor({ fsWatcher, hookListener } = {}) {
    super();

    // filePath -> per-file processing state, for files currently known to
    // this adapter (session files: line-buffering + foreground-subagent
    // tracking; sub-agent files: just enough to label an idle-timeout
    // backstop, though that's actually re-derived straight from the path
    // in `_onIdle` rather than read from here — see its comment).
    this._fileStates = new Map();

    // agentIds for which a *real* subagent.stop (hook-sourced, or this
    // backstop itself) has already been emitted. Whichever of
    // {hook-sourced SubagentStop, file-watch idle-timeout} happens first
    // for a given agentId records it here; the other, when it later
    // checks, finds it and skips — so the two sources never both fire a
    // subagent.stop for the same sub-agent.
    this._recentRealStops = new Set();

    this._onNewContent = this._onNewContent.bind(this);
    this._onIdle = this._onIdle.bind(this);
    this._onHookEvent = this._onHookEvent.bind(this);

    fsWatcher.watch({
      root: PROJECTS_DIR,
      glob: PROJECTS_GLOB,
      idleTimeoutMs: SUBAGENT_IDLE_MS,
      onNewContent: this._onNewContent,
      onIdle: this._onIdle,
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
    this._recentRealStops.clear();
  }

  // ── File-watch entry point ────────────────────────────────────────────

  _onNewContent(filePath, newText, { isStartup }) {
    const classified = classifyPath(filePath);
    if (!classified) return;

    const isFirstSight = !this._fileStates.has(filePath);
    if (isFirstSight) {
      this._fileStates.set(
        filePath,
        classified.kind === 'session'
          ? { kind: 'session', sessionId: classified.sessionId, lineBuffer: '', activeSubagentToolIds: new Set(), cwd: null }
          : { kind: 'subagent', sessionId: classified.sessionId, agentId: classified.agentId },
      );
    }

    if (classified.kind === 'subagent') {
      // No further content interpretation happens for a sub-agent's own
      // file (today's jsonl-watcher.js only ever extracted cwd from it,
      // which has no slot in the common vocabulary and is dropped here —
      // sub-agent events never carry cwd, only the main session's do, see
      // below); any growth at all is itself the "still working" signal.
      if (isFirstSight) {
        this._emitEvent(isStartup ? 'state.sync' : 'subagent.start', {
          sessionId: classified.sessionId,
          agentId: classified.agentId,
        });
      }
      if (newText) {
        this._emitEvent('activity.seen', { sessionId: classified.sessionId, agentId: classified.agentId });
      }
      return;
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

    // Extract cwd from the first record (in file order) that has it — same
    // extraction logic as old jsonl-watcher.js's "first record that has
    // it" — but surfaced on the one-shot discovery event itself (there is
    // no later "it changed"/cwd-only event in the common vocabulary, so a
    // session whose first-seen chunk doesn't yet contain cwd simply won't
    // have it on this event; main-session only, never on sub-agent events).
    if (isFirstSight) {
      if (!state.cwd) {
        const withCwd = records.find((r) => r && typeof r.cwd === 'string');
        if (withCwd) state.cwd = withCwd.cwd;
      }
      const fields = { sessionId: classified.sessionId };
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

  _splitLines(state, newText) {
    const text = state.lineBuffer + newText;
    const pieces = text.split('\n');
    state.lineBuffer = pieces.pop() || '';
    return pieces;
  }

  // onIdle fires for ANY file matched by this adapter's one watch
  // registration, including main session files — those are a no-op here;
  // only a background sub-agent file going idle means anything.
  //
  // The agentId/sessionId are re-derived straight from the path (not read
  // back out of `_fileStates`) so this correlates correctly even if the
  // sub-agent's start was learned about purely via a hook, with this
  // adapter never having seen a single byte of the file itself.
  _onIdle(filePath) {
    this._fileStates.delete(filePath);

    const classified = classifyPath(filePath);
    if (!classified || classified.kind !== 'subagent') return;

    const { sessionId, agentId } = classified;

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
