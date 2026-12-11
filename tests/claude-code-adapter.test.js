'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createClaudeCodeAdapter } = require('../lib/claude-code-adapter');
const { createFsActivityWatcher } = require('../lib/fs-activity-watcher');
const { isValidEvent } = require('../lib/activity-events');

const PROJ_ROOT = '/fake/home/.claude/projects';
const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SESSION_ID_2 = 'cccccccc-0000-0000-0000-000000000002';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sessionFilePath(id = SESSION_ID) {
  return path.join(PROJ_ROOT, 'proj', `${id}.jsonl`);
}

function subagentFilePath(agentId, sessionId = SESSION_ID) {
  return path.join(PROJ_ROOT, 'proj', sessionId, 'subagents', `agent-${agentId}.jsonl`);
}

function line(obj) {
  return JSON.stringify(obj) + '\n';
}

function lines(...objs) {
  return objs.map((o) => JSON.stringify(o)).join('\n') + '\n';
}

// Builds a fresh adapter wired to jest-mocked fsWatcher/hookListener stubs,
// and hands back direct access to the callbacks the adapter registered with
// them — this is how most tests drive the adapter without any real file
// I/O or HTTP server, matching how Task 1's fs watcher and Task 2's hook
// listener actually invoke an adapter (direct callback / direct handler
// call). The adapter registers TWO separate fsWatcher.watch() calls (one
// for main session files, one for background sub-agent files — see
// lib/claude-code-adapter.js's constructor comment for why they must stay
// separate), so this hands back both registrations distinctly.
function setup(opts = {}) {
  const fsWatcher = { watch: jest.fn(), unwatch: jest.fn(), start: jest.fn(), stop: jest.fn() };
  const hookListener = { registerAgent: jest.fn(), start: jest.fn(), stop: jest.fn(), port: 0 };
  const adapter = createClaudeCodeAdapter({ fsWatcher, hookListener, ...opts });
  const registrations = fsWatcher.watch.mock.calls.map((c) => c[0]);
  const sessionRegistration = registrations.find((r) => !r.glob.includes('subagents'));
  const subagentRegistration = registrations.find((r) => r.glob.includes('subagents'));
  const hookCall = hookListener.registerAgent.mock.calls.find((c) => c[0] === 'claude-code');
  const hookHandler = hookCall && hookCall[1];
  return { adapter, fsWatcher, hookListener, registrations, sessionRegistration, subagentRegistration, hookHandler };
}

function collect(adapter) {
  const events = [];
  adapter.on('activity-event', (e) => events.push(e));
  return events;
}

// ─── Construction / wiring ───────────────────────────────────────────────────

describe('construction', () => {
  test('registers exactly two watches on the Claude Code projects root: one for main session files, one for background sub-agent files', () => {
    const { registrations, sessionRegistration, subagentRegistration } = setup();
    expect(registrations).toHaveLength(2);

    for (const reg of registrations) {
      expect(reg.root).toContain('.claude');
      expect(reg.root.endsWith('projects') || reg.root.includes(`${path.sep}projects`)).toBe(true);
      expect(typeof reg.glob).toBe('string');
      expect(reg.glob).toContain('.jsonl');
      expect(typeof reg.idleTimeoutMs).toBe('number');
      expect(typeof reg.onNewContent).toBe('function');
      expect(typeof reg.onIdle).toBe('function');
    }

    expect(sessionRegistration).toBeDefined();
    expect(subagentRegistration).toBeDefined();
    expect(subagentRegistration.glob).toContain('subagents');
    // The two registrations must use different onIdle callbacks — this is
    // what makes "idle-teardown never reaches a main session file" a
    // structural property rather than a runtime check.
    expect(sessionRegistration.onIdle).not.toBe(subagentRegistration.onIdle);
  });

  test('registers a hook handler under the "claude-code" tag', () => {
    const { hookHandler } = setup();
    expect(typeof hookHandler).toBe('function');
  });
});

// ─── Step 1: content-parsing behaviors (ported from jsonl-watcher.js) ────────

describe('content parsing — turn.end (was Stop)', () => {
  test('a system/turn_duration record emits turn.end', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      line({ type: 'system', subtype: 'turn_duration' }),
      { isStartup: false },
    );
    expect(events.some((e) => e.type === 'turn.end' && e.sessionId === SESSION_ID)).toBe(true);
  });

  test('turn_duration does NOT stop an active foreground subagent', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      lines(
        { type: 'progress', parentToolUseID: 'ptool-1', data: { type: 'agent_progress' } },
        { type: 'system', subtype: 'turn_duration' },
      ),
      { isStartup: false },
    );
    expect(events.some((e) => e.type === 'subagent.stop')).toBe(false);
  });
});

describe('content parsing — assistant tool_use emits tool.start (was silently added to pendingTools, no event)', () => {
  test('an assistant record with tool_use content emits tool.start with the right toolUseId', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }),
      { isStartup: false },
    );
    const ev = events.find((e) => e.type === 'tool.start');
    expect(ev).toBeDefined();
    expect(ev.toolUseId).toBe('t1');
    expect(ev.sessionId).toBe(SESSION_ID);
  });

  test('no PERMISSION_EXEMPT_TOOLS left: Task/Agent/AskUserQuestion tool-use records still emit tool.start like any other tool', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      line({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'task-1', name: 'Task', input: {} },
            { type: 'tool_use', id: 'agent-1', name: 'Agent', input: {} },
            { type: 'tool_use', id: 'ask-1', name: 'AskUserQuestion', input: {} },
          ],
        },
      }),
      { isStartup: false },
    );
    const started = events.filter((e) => e.type === 'tool.start').map((e) => e.toolUseId);
    expect(started.sort()).toEqual(['agent-1', 'ask-1', 'task-1']);
  });
});

describe('content parsing — assistant text-only (deliberate semantic shift: NOT prompt.submit anymore)', () => {
  test('an assistant record with non-empty text and no tool use emits activity.seen, NOT prompt.submit — prompt.submit is now reserved for a real user-submitted prompt (hook-sourced); this file-derived signal is only the tool-free "still working" pulse', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Here is my plan.' }] } }),
      { isStartup: false },
    );
    expect(events.some((e) => e.type === 'activity.seen' && e.sessionId === SESSION_ID)).toBe(true);
    expect(events.some((e) => e.type === 'prompt.submit')).toBe(false);
  });

  test('an assistant record with whitespace-only text does NOT emit activity.seen', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      line({ type: 'assistant', message: { content: [{ type: 'text', text: '   \n  ' }] } }),
      { isStartup: false },
    );
    expect(events.some((e) => e.type === 'activity.seen')).toBe(false);
  });

  test('an assistant record with both tool_use and text emits tool.start but not an extra activity.seen', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      line({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Running it now.' }, { type: 'tool_use', id: 't2', name: 'Bash', input: {} }] },
      }),
      { isStartup: false },
    );
    expect(events.some((e) => e.type === 'tool.start' && e.toolUseId === 't2')).toBe(true);
    expect(events.some((e) => e.type === 'activity.seen')).toBe(false);
  });
});

describe('content parsing — user tool_result emits tool.end / tool.failed (was silently removed from pendingTools)', () => {
  test('a tool_result emits tool.end for the matching toolUseId', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bash-2', content: 'ok' }] } }),
      { isStartup: false },
    );
    const ev = events.find((e) => e.type === 'tool.end');
    expect(ev).toBeDefined();
    expect(ev.toolUseId).toBe('bash-2');
    expect(events.some((e) => e.type === 'tool.failed')).toBe(false);
  });

  test('a tool_result with is_error:true ALSO emits tool.failed for that toolUseId', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bash-3', is_error: true }] } }),
      { isStartup: false },
    );
    expect(events.some((e) => e.type === 'tool.end' && e.toolUseId === 'bash-3')).toBe(true);
    expect(events.some((e) => e.type === 'tool.failed' && e.toolUseId === 'bash-3')).toBe(true);
  });
});

describe('content parsing — foreground subagent detection (agent_progress)', () => {
  test('a progress/agent_progress record emits subagent.start the first time, tagged with that agentId', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      line({ type: 'progress', parentToolUseID: 'ptool-fg-1', toolUseID: 'tuse-1', data: { type: 'agent_progress' } }),
      { isStartup: false },
    );
    const ev = events.find((e) => e.type === 'subagent.start');
    expect(ev).toBeDefined();
    expect(ev.sessionId).toBe(SESSION_ID);
    expect(ev.agentId).toBe('ptool-fg-1');
  });

  test('falls back to toolUseID when parentToolUseID is absent', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      line({ type: 'progress', toolUseID: 'tuse-fallback', data: { type: 'agent_progress' } }),
      { isStartup: false },
    );
    expect(events.find((e) => e.type === 'subagent.start').agentId).toBe('tuse-fallback');
  });

  test('a repeat agent_progress record for an already-started subagent emits activity.seen (tagged with that agentId) instead of a second subagent.start', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      lines(
        { type: 'progress', parentToolUseID: 'ptool-1', data: { type: 'agent_progress' } },
        { type: 'progress', parentToolUseID: 'ptool-1', data: { type: 'agent_progress' } },
      ),
      { isStartup: false },
    );
    expect(events.filter((e) => e.type === 'subagent.start')).toHaveLength(1);
    expect(events.some((e) => e.type === 'activity.seen' && e.agentId === 'ptool-1')).toBe(true);
  });

  test('a tool_result matching an active foreground subagent tool id emits subagent.stop with that id as agentId', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      lines(
        { type: 'progress', parentToolUseID: 'ptool-a', data: { type: 'agent_progress' } },
        { type: 'progress', parentToolUseID: 'ptool-b', data: { type: 'agent_progress' } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ptool-a' }] } },
      ),
      { isStartup: false },
    );
    expect(events.filter((e) => e.type === 'subagent.stop').map((e) => e.agentId)).toEqual(['ptool-a']);
  });
});

describe('content parsing — malformed input is tolerated', () => {
  test('a malformed JSON line is silently skipped and does not throw', () => {
    const { sessionRegistration } = setup();
    expect(() => {
      sessionRegistration.onNewContent(sessionFilePath(), 'not-valid-json\n', { isStartup: false });
    }).not.toThrow();
  });

  test('a record whose message.content is not an array is silently ignored', () => {
    const { sessionRegistration } = setup();
    expect(() => {
      sessionRegistration.onNewContent(sessionFilePath(), line({ type: 'assistant', message: { content: 'nope' } }), { isStartup: false });
    }).not.toThrow();
  });
});

describe('content parsing — startup catch-up emits state.sync (was SessionSeen / old startup SubagentStart)', () => {
  test('startup discovery of a pre-existing main session file emits state.sync, not session.start', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(sessionFilePath(), '', { isStartup: true });
    expect(events.some((e) => e.type === 'state.sync' && e.sessionId === SESSION_ID)).toBe(true);
    expect(events.some((e) => e.type === 'session.start')).toBe(false);
  });

  test('startup discovery of a pre-existing background subagent file emits state.sync tagged with agentId, not subagent.start', () => {
    const { adapter, subagentRegistration } = setup();
    const events = collect(adapter);
    subagentRegistration.onNewContent(subagentFilePath('ag-startup'), '', { isStartup: true });
    const ev = events.find((e) => e.type === 'state.sync' && e.agentId === 'ag-startup');
    expect(ev).toBeDefined();
    expect(ev.sessionId).toBe(SESSION_ID);
    expect(events.some((e) => e.type === 'subagent.start')).toBe(false);
  });

  test('live (non-startup) discovery of a brand-new main session file emits session.start', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(sessionFilePath(SESSION_ID_2), '', { isStartup: false });
    expect(events.some((e) => e.type === 'session.start' && e.sessionId === SESSION_ID_2)).toBe(true);
  });

  test('live (non-startup) discovery of a brand-new background subagent file emits subagent.start', () => {
    const { adapter, subagentRegistration } = setup();
    const events = collect(adapter);
    subagentRegistration.onNewContent(subagentFilePath('ag-live'), '', { isStartup: false });
    expect(events.some((e) => e.type === 'subagent.start' && e.agentId === 'ag-live')).toBe(true);
  });

  test('a background subagent file growing after discovery emits activity.seen tagged with its agentId', () => {
    const { adapter, subagentRegistration } = setup();
    subagentRegistration.onNewContent(subagentFilePath('ag-active'), '', { isStartup: false });
    const events = collect(adapter);
    subagentRegistration.onNewContent(subagentFilePath('ag-active'), line({ cwd: '/a' }), { isStartup: false });
    expect(events.some((e) => e.type === 'activity.seen' && e.agentId === 'ag-active')).toBe(true);
  });
});

describe('content parsing — cwd threaded onto the main session\'s discovery event only', () => {
  test('a main-session record carrying cwd in the startup-scan chunk produces a state.sync event carrying that cwd', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(),
      lines({ type: 'user', cwd: '/home/me/project', message: { content: [{ type: 'text', text: 'hi' }] } }),
      { isStartup: true },
    );
    const ev = events.find((e) => e.type === 'state.sync');
    expect(ev).toBeDefined();
    expect(ev.cwd).toBe('/home/me/project');
  });

  test('a main-session record carrying cwd in the first live-discovery chunk produces a session.start event carrying that cwd', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(
      sessionFilePath(SESSION_ID_2),
      lines({ type: 'user', cwd: '/home/me/other', message: { content: [{ type: 'text', text: 'hi' }] } }),
      { isStartup: false },
    );
    const ev = events.find((e) => e.type === 'session.start');
    expect(ev).toBeDefined();
    expect(ev.cwd).toBe('/home/me/other');
  });

  test('a main-session discovery event with no cwd in its initial chunk omits the cwd field entirely', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(sessionFilePath(), '', { isStartup: true });
    const ev = events.find((e) => e.type === 'state.sync');
    expect(ev).toBeDefined();
    expect(ev).not.toHaveProperty('cwd');
  });

  test('a background subagent file carrying cwd never gets a cwd field on its own discovery or activity events', () => {
    const { adapter, subagentRegistration } = setup();
    const events = collect(adapter);
    subagentRegistration.onNewContent(subagentFilePath('ag-cwd'), line({ cwd: '/should/not/appear' }), { isStartup: false });
    const started = events.find((e) => e.type === 'subagent.start');
    const seen = events.find((e) => e.type === 'activity.seen');
    expect(started).toBeDefined();
    expect(started).not.toHaveProperty('cwd');
    expect(seen).toBeDefined();
    expect(seen).not.toHaveProperty('cwd');
  });
});

// ─── Step 2: native-hook mapping ─────────────────────────────────────────────

describe('native hook mapping', () => {
  function hookPayload(hookEventName, extra = {}) {
    return { hook_event_name: hookEventName, session_id: SESSION_ID, ...extra };
  }

  test.each([
    ['SessionStart', 'session.start'],
    ['SessionEnd', 'session.end'],
    ['UserPromptSubmit', 'prompt.submit'],
    ['Stop', 'turn.end'],
    ['PermissionRequest', 'permission.required'],
    ['PreCompact', 'compact.start'],
  ])('%s hook payload emits %s', (hookEventName, commonType) => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler(hookPayload(hookEventName));
    expect(events).toEqual([{ type: commonType, sessionId: SESSION_ID }]);
  });

  test('PreToolUse hook payload emits tool.start with sessionId and toolUseId', () => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler(hookPayload('PreToolUse', { tool_use_id: 'tu-1', tool_name: 'Bash', tool_input: {} }));
    expect(events).toEqual([{ type: 'tool.start', sessionId: SESSION_ID, toolUseId: 'tu-1' }]);
  });

  test('PostToolUse hook payload emits tool.end with sessionId and toolUseId', () => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler(hookPayload('PostToolUse', { tool_use_id: 'tu-2' }));
    expect(events).toEqual([{ type: 'tool.end', sessionId: SESSION_ID, toolUseId: 'tu-2' }]);
  });

  test('PostToolUseFailure hook payload emits tool.failed with sessionId and toolUseId', () => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler(hookPayload('PostToolUseFailure', { tool_use_id: 'tu-3' }));
    expect(events).toEqual([{ type: 'tool.failed', sessionId: SESSION_ID, toolUseId: 'tu-3' }]);
  });

  test('SubagentStart hook payload emits subagent.start with sessionId, agentId and agentType', () => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler(hookPayload('SubagentStart', { agent_id: 'ag-1', agent_type: 'explore' }));
    expect(events).toEqual([{ type: 'subagent.start', sessionId: SESSION_ID, agentId: 'ag-1', agentType: 'explore' }]);
  });

  test('SubagentStop hook payload emits subagent.stop with sessionId, agentId and agentType', () => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler(hookPayload('SubagentStop', { agent_id: 'ag-1', agent_type: 'explore' }));
    expect(events).toEqual([{ type: 'subagent.stop', sessionId: SESSION_ID, agentId: 'ag-1', agentType: 'explore' }]);
  });

  test('an unrecognized hook_event_name emits no event', () => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler(hookPayload('PostToolBatch'));
    hookHandler(hookPayload('StopFailure'));
    hookHandler(hookPayload('Interrupt'));
    expect(events).toHaveLength(0);
  });

  test('a PreToolUse without agent_id (main-session tool call) omits agentId from the emitted event', () => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler(hookPayload('PreToolUse', { tool_use_id: 'tu-main' }));
    expect(events[0]).not.toHaveProperty('agentId');
  });

  test('a PreToolUse with agent_id (sub-agent tool call) includes agentId', () => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler(hookPayload('PreToolUse', { tool_use_id: 'tu-sub', agent_id: 'ag-9' }));
    expect(events[0].agentId).toBe('ag-9');
  });

  test('_onHookEvent does not throw on malformed/garbage payloads', () => {
    const { hookHandler } = setup();
    expect(() => hookHandler(null)).not.toThrow();
    expect(() => hookHandler(undefined)).not.toThrow();
    expect(() => hookHandler({})).not.toThrow();
    expect(() => hookHandler('not an object')).not.toThrow();
    expect(() => hookHandler({ hook_event_name: 'PreToolUse' })).not.toThrow(); // missing session_id
  });
});

// ─── Step 3: correlation between hook-sourced and file-sourced signals ──────

describe('correlation — hook-sourced subagent.stop vs. file-watch idle-timeout backstop', () => {
  test('a file-watch idle-timeout does NOT emit a backstop subagent.stop if a hook-sourced one already arrived for that agentId', () => {
    const { adapter, subagentRegistration, hookHandler } = setup();
    const events = collect(adapter);

    hookHandler({ hook_event_name: 'SubagentStop', session_id: SESSION_ID, agent_id: 'ag1', agent_type: 'explore' });
    subagentRegistration.onIdle(subagentFilePath('ag1'));

    expect(events.filter((e) => e.type === 'subagent.stop' && e.agentId === 'ag1')).toHaveLength(1);
  });

  test('a file-watch idle-timeout DOES emit a backstop subagent.stop if no hook-sourced one ever arrived', () => {
    const { adapter, subagentRegistration, hookHandler } = setup();
    const events = collect(adapter);

    hookHandler({ hook_event_name: 'SubagentStart', session_id: SESSION_ID, agent_id: 'ag2', agent_type: 'explore' });
    subagentRegistration.onIdle(subagentFilePath('ag2'));

    expect(events.some((e) => e.type === 'subagent.stop' && e.agentId === 'ag2')).toBe(true);
  });

  test('a hook-sourced subagent.stop arriving AFTER the file-watch idle-timeout backstop already fired for that agentId does not emit a second subagent.stop (symmetric with the hook-first case)', () => {
    const { adapter, subagentRegistration, hookHandler } = setup();
    const events = collect(adapter);

    subagentRegistration.onIdle(subagentFilePath('ag3')); // backstop fires first
    hookHandler({ hook_event_name: 'SubagentStop', session_id: SESSION_ID, agent_id: 'ag3', agent_type: 'explore' }); // late hook arrives

    expect(events.filter((e) => e.type === 'subagent.stop' && e.agentId === 'ag3')).toHaveLength(1);
  });

  test('an idle-timeout firing for a main session file is a pure no-op (nothing emitted, no state lost — see the real-watcher integration test below for the full regression)', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onIdle(sessionFilePath());
    expect(events).toHaveLength(0);
  });
});

// ─── Regression: idle-teardown must never corrupt a main session's state ───
// This is deliberately driven through the REAL fs-activity-watcher (not the
// hand-rolled stub every other test above uses) — the bug this guards
// against (a spurious duplicate session.start + lost cwd after an ordinary
// multi-second pause) only manifests through fs-activity-watcher's actual
// idle -> teardown -> silent re-registration-on-next-scan sequence, which a
// mocked collaborator can't exercise.

describe('regression — idle-teardown on a main session file (real fs-activity-watcher)', () => {
  test('a main session file that idles past the timeout and later receives new content does not re-fire session.start/state.sync and does not lose its cwd', async () => {
    const projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'peon-pet-cca-real-'));
    const projDir = path.join(projectsRoot, 'proj');
    fs.mkdirSync(projDir);
    const sessionId = 'bbbbbbbb-1111-2222-3333-444444444444';
    const filePath = path.join(projDir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      filePath,
      JSON.stringify({ type: 'user', cwd: '/real/project', message: { content: [{ type: 'text', text: 'hi' }] } }) + '\n',
    );

    const realFsWatcher = createFsActivityWatcher();
    const hookListener = { registerAgent: jest.fn(), start: jest.fn(), stop: jest.fn(), port: 0 };
    const adapter = createClaudeCodeAdapter({ fsWatcher: realFsWatcher, hookListener, projectsDir: projectsRoot });
    const events = collect(adapter);

    await realFsWatcher.start(); // startup scan discovers the pre-existing file

    const discoveryAfterStartup = events.filter((e) => e.type === 'state.sync' || e.type === 'session.start');
    expect(discoveryAfterStartup).toHaveLength(1);
    expect(discoveryAfterStartup[0].type).toBe('state.sync');
    expect(discoveryAfterStartup[0].sessionId).toBe(sessionId);
    expect(discoveryAfterStartup[0].cwd).toBe('/real/project');

    // Let the file sit idle past the adapter's idle timeout with no writes
    // at all — an ordinary multi-second pause between turns, not a new
    // session. This is long enough for fs-activity-watcher's real idle
    // timer (5s) to fire, tear the file down internally, and (since it
    // remembers the offset) silently re-register it on its next 1s scan.
    await new Promise((r) => setTimeout(r, 5500));

    fs.appendFileSync(
      filePath,
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tool-after-idle', name: 'Bash', input: {} }] },
      }) + '\n',
    );
    await new Promise((r) => setTimeout(r, 1300)); // allow the next periodic scan to re-register and read it

    await realFsWatcher.stop();

    const discoveryAfterIdle = events.filter((e) => e.type === 'state.sync' || e.type === 'session.start');
    // Still just the one discovery event from startup — the idle gap must
    // not have caused a second one (which would also have meant a lost cwd,
    // since a fresh "first sight" wouldn't have the original first-chunk cwd).
    expect(discoveryAfterIdle).toHaveLength(1);

    // And the file is still genuinely being watched/interpreted after the
    // idle gap — the new content's own signal came through correctly.
    expect(
      events.some((e) => e.type === 'tool.start' && e.toolUseId === 'tool-after-idle' && e.sessionId === sessionId),
    ).toBe(true);
  }, 15000);
});

// ─── Startup staleness filter + state.sync timestamp ─────────────────────

describe('startup catch-up — staleness filter and real mtime', () => {
  test('both registrations configure a startup age cutoff with the watcher', () => {
    const { registrations } = setup();
    for (const reg of registrations) {
      expect(typeof reg.startupMaxAgeMs).toBe('number');
      expect(reg.startupMaxAgeMs).toBeGreaterThan(0);
    }
  });

  test('state.sync carries the mtimeMs the watcher reported as its timestamp (main session and sub-agent)', () => {
    const { adapter, sessionRegistration, subagentRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(sessionFilePath(), '', { isStartup: true, mtimeMs: 1234567 });
    subagentRegistration.onNewContent(subagentFilePath('ag-ts'), '', { isStartup: true, mtimeMs: 7654321 });
    const syncs = events.filter((e) => e.type === 'state.sync');
    expect(syncs.find((e) => !e.agentId).timestamp).toBe(1234567);
    expect(syncs.find((e) => e.agentId === 'ag-ts').timestamp).toBe(7654321);
  });

  test('a live session.start carries no timestamp (main.js uses "now")', () => {
    const { adapter, sessionRegistration } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(sessionFilePath(), '', { isStartup: false, mtimeMs: 1234567 });
    expect(events.find((e) => e.type === 'session.start')).not.toHaveProperty('timestamp');
  });

  test('real watcher: a recent transcript yields state.sync stamped with its real mtime; a stale one is not replayed at all but is still tracked', async () => {
    const projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'peon-pet-cca-stale-'));
    const projDir = path.join(projectsRoot, 'proj');
    fs.mkdirSync(projDir);
    const recentId = 'dddddddd-1111-2222-3333-444444444444';
    const staleId = 'eeeeeeee-1111-2222-3333-444444444444';
    const recentPath = path.join(projDir, `${recentId}.jsonl`);
    const stalePath = path.join(projDir, `${staleId}.jsonl`);
    const record = (extra) => JSON.stringify({ type: 'assistant', cwd: '/p', message: { content: [{ type: 'tool_use', id: extra, name: 'Bash', input: {} }] } }) + '\n';
    fs.writeFileSync(recentPath, record('recent-tool'));
    fs.writeFileSync(stalePath, record('stale-tool'));
    const recentTime = new Date(Date.now() - 2 * 60 * 1000); // 2 min ago
    const staleTime = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2 h ago
    fs.utimesSync(recentPath, recentTime, recentTime);
    fs.utimesSync(stalePath, staleTime, staleTime);
    const recentMtime = fs.statSync(recentPath).mtimeMs;

    const realFsWatcher = createFsActivityWatcher();
    const hookListener = { registerAgent: jest.fn(), start: jest.fn(), stop: jest.fn(), port: 0 };
    const adapter = createClaudeCodeAdapter({ fsWatcher: realFsWatcher, hookListener, projectsDir: projectsRoot });
    const events = collect(adapter);
    await realFsWatcher.start();

    const syncs = events.filter((e) => e.type === 'state.sync');
    expect(syncs).toEqual([{ type: 'state.sync', sessionId: recentId, cwd: '/p', timestamp: recentMtime }]);
    expect(events.some((e) => e.sessionId === staleId)).toBe(false);
    expect(events.some((e) => e.toolUseId === 'stale-tool')).toBe(false);

    // The stale session is resumed: only the genuinely new content arrives,
    // announced as a live session.start (not a startup state.sync).
    fs.appendFileSync(stalePath, record('resumed-tool'));
    await new Promise((r) => setTimeout(r, 800));
    await realFsWatcher.stop();
    const staleEvents = events.filter((e) => e.sessionId === staleId);
    expect(staleEvents.map((e) => e.type)).toEqual(['session.start', 'tool.start']);
    expect(staleEvents[1].toolUseId).toBe('resumed-tool');
  }, 10000);
});

// ─── Startup replay: every replayed event carries the file's mtime ──────
//
// A recent-enough transcript (under the staleness cutoff) has its content
// replayed at startup. Every event that replay produces must be stamped with
// the file's mtime — not just state.sync — or main.js would stamp the
// replayed tool.start/activity.seen/tool.end/turn.end with "now", undoing
// state.sync's correct timestamp and (with a trailing unresolved tool_use)
// handing a long-dead session a fresh in-flight keep-alive window.

describe('startup replay — every replayed event is stamped with the file mtime', () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const assistantTool = (id) => ({ type: 'assistant', cwd: '/p', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] } });
  const userResult = (id) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } });
  const assistantText = { type: 'assistant', message: { content: [{ type: 'text', text: 'thinking out loud' }] } };
  const turnDuration = { type: 'system', subtype: 'turn_duration' };

  test('real watcher: an 8-minute-old transcript ending in a dangling tool_use replays with the old mtime on every event; later live content carries none', async () => {
    const projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'peon-pet-cca-replay-'));
    const projDir = path.join(projectsRoot, 'proj');
    fs.mkdirSync(projDir);
    const id = 'abababab-1111-2222-3333-444444444444';
    const fp = path.join(projDir, `${id}.jsonl`);
    fs.writeFileSync(fp, lines(
      assistantText,
      assistantTool('tu-done'),
      userResult('tu-done'),
      turnDuration,
      assistantTool('tu-dangling'), // killed mid-tool-call: no tool_result ever
    ));
    const oldTime = new Date(Date.now() - 8 * 60 * 1000);
    fs.utimesSync(fp, oldTime, oldTime);
    const oldMtime = fs.statSync(fp).mtimeMs;

    const realFsWatcher = createFsActivityWatcher();
    const hookListener = { registerAgent: jest.fn(), start: jest.fn(), stop: jest.fn(), port: 0 };
    const adapter = createClaudeCodeAdapter({ fsWatcher: realFsWatcher, hookListener, projectsDir: projectsRoot });
    const events = collect(adapter);
    await realFsWatcher.start();

    const replayed = events.filter((e) => e.sessionId === id);
    expect(replayed.map((e) => e.type)).toEqual(['state.sync', 'activity.seen', 'tool.start', 'tool.end', 'turn.end', 'tool.start']);
    expect(replayed.find((e) => e.toolUseId === 'tu-dangling').type).toBe('tool.start');
    for (const e of replayed) expect(e.timestamp).toBe(oldMtime);
    // Nothing replayed looks fresh: every event is ~8 minutes old.
    for (const e of replayed) expect(Date.now() - e.timestamp).toBeGreaterThan(7 * 60 * 1000);

    // The session resumes for real: live content is "now" (no timestamp).
    const before = events.length;
    fs.appendFileSync(fp, line(userResult('tu-dangling')));
    await wait(800);
    await realFsWatcher.stop();
    adapter.stop();
    const live = events.slice(before).filter((e) => e.sessionId === id);
    expect(live.map((e) => e.type)).toEqual(['tool.end']);
    expect(live[0]).not.toHaveProperty('timestamp');
  }, 10000);

  test('real watcher: a transcript modified seconds ago (genuinely mid-tool-call at launch) replays its dangling tool_use stamped with that recent mtime', async () => {
    const projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'peon-pet-cca-replay-'));
    const projDir = path.join(projectsRoot, 'proj');
    fs.mkdirSync(projDir);
    const id = 'acacacac-1111-2222-3333-444444444444';
    const fp = path.join(projDir, `${id}.jsonl`);
    fs.writeFileSync(fp, line(assistantTool('tu-live')));
    const recentMtime = fs.statSync(fp).mtimeMs;

    const realFsWatcher = createFsActivityWatcher();
    const hookListener = { registerAgent: jest.fn(), start: jest.fn(), stop: jest.fn(), port: 0 };
    const adapter = createClaudeCodeAdapter({ fsWatcher: realFsWatcher, hookListener, projectsDir: projectsRoot });
    const events = collect(adapter);
    await realFsWatcher.start();
    await realFsWatcher.stop();
    adapter.stop();

    const start = events.find((e) => e.type === 'tool.start' && e.toolUseId === 'tu-live');
    expect(start).toBeDefined();
    expect(start.timestamp).toBe(recentMtime);
    expect(Date.now() - start.timestamp).toBeLessThan(5000);
  });

  test('real watcher: a replayed sub-agent file is stamped with its mtime, and a long-dead dangling tool does not get a fresh busy window', async () => {
    const projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'peon-pet-cca-replay-sub-'));
    const subDir = path.join(projectsRoot, 'proj', SESSION_ID, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const deadPath = path.join(subDir, 'agent-ag-dead.jsonl');
    const livePath = path.join(subDir, 'agent-ag-working.jsonl');
    fs.writeFileSync(deadPath, line(assistantTool('tu-dead')));
    fs.writeFileSync(livePath, line(assistantTool('tu-working')));
    const oldTime = new Date(Date.now() - 8 * 60 * 1000);
    fs.utimesSync(deadPath, oldTime, oldTime);
    const deadMtime = fs.statSync(deadPath).mtimeMs;

    const realFsWatcher = createFsActivityWatcher();
    const hookListener = { registerAgent: jest.fn(), start: jest.fn(), stop: jest.fn(), port: 0 };
    // Busy bound (3s) far shorter than the dead file's age (8 min) but far
    // longer than the idle timeout: the dead sub-agent must be stopped at its
    // first idle check, while the just-written one stays busy.
    const adapter = createClaudeCodeAdapter({
      fsWatcher: realFsWatcher, hookListener, projectsDir: projectsRoot, idleTimeoutMs: 200, subagentMaxBusyMs: 3000,
    });
    const events = collect(adapter);
    await realFsWatcher.start();

    const deadReplay = events.filter((e) => e.agentId === 'ag-dead');
    expect(deadReplay.map((e) => e.type)).toEqual(['state.sync', 'activity.seen']);
    for (const e of deadReplay) expect(e.timestamp).toBe(deadMtime);

    await wait(1000);
    await realFsWatcher.stop();
    adapter.stop();
    expect(events.filter((e) => e.type === 'subagent.stop' && e.agentId === 'ag-dead')).toHaveLength(1);
    expect(events.some((e) => e.type === 'subagent.stop' && e.agentId === 'ag-working')).toBe(false);
  }, 10000);
});

// ─── subagent.stop is a lasting one-shot per agentId ─────────────────────

describe('correlation — subagent.stop fires exactly once per stop, regardless of repeats', () => {
  test('repeated idle backstops for the same finished sub-agent emit exactly one subagent.stop', () => {
    const { adapter, subagentRegistration } = setup();
    const events = collect(adapter);
    subagentRegistration.onNewContent(subagentFilePath('ag-r'), line({ x: 1 }), { isStartup: false });
    subagentRegistration.onIdle(subagentFilePath('ag-r'));
    subagentRegistration.onIdle(subagentFilePath('ag-r'));
    subagentRegistration.onIdle(subagentFilePath('ag-r'));
    expect(events.filter((e) => e.type === 'subagent.stop')).toHaveLength(1);
    adapter.stop();
  });

  test('a hook stop followed by several idle backstops (and a late repeat hook) emits exactly one subagent.stop', () => {
    const { adapter, subagentRegistration, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler({ hook_event_name: 'SubagentStop', session_id: SESSION_ID, agent_id: 'ag-h' });
    subagentRegistration.onIdle(subagentFilePath('ag-h'));
    subagentRegistration.onIdle(subagentFilePath('ag-h'));
    hookHandler({ hook_event_name: 'SubagentStop', session_id: SESSION_ID, agent_id: 'ag-h' });
    expect(events.filter((e) => e.type === 'subagent.stop')).toHaveLength(1);
  });

  test('a sub-agent that starts again after being stopped is live again, and its next stop is emitted', () => {
    const { adapter, subagentRegistration, hookHandler } = setup();
    const events = collect(adapter);
    subagentRegistration.onNewContent(subagentFilePath('ag-again'), line({ x: 1 }), { isStartup: false });
    subagentRegistration.onIdle(subagentFilePath('ag-again'));
    hookHandler({ hook_event_name: 'SubagentStart', session_id: SESSION_ID, agent_id: 'ag-again' });
    hookHandler({ hook_event_name: 'SubagentStop', session_id: SESSION_ID, agent_id: 'ag-again' });
    expect(events.filter((e) => e.type === 'subagent.stop')).toHaveLength(2);
  });

  test('trailing file writes landing just after a hook-sourced stop do not re-announce the sub-agent', () => {
    const { adapter, subagentRegistration, hookHandler } = setup();
    subagentRegistration.onNewContent(subagentFilePath('ag-trail'), line({ x: 1 }), { isStartup: false });
    const events = collect(adapter);
    hookHandler({ hook_event_name: 'SubagentStop', session_id: SESSION_ID, agent_id: 'ag-trail' });
    subagentRegistration.onNewContent(subagentFilePath('ag-trail'), line({ x: 2 }), { isStartup: false });
    subagentRegistration.onIdle(subagentFilePath('ag-trail'));
    expect(events.map((e) => e.type)).toEqual(['subagent.stop']);
  });

  test('real watcher: a finished sub-agent file left alone across many idle-timeout periods produces exactly one subagent.stop', async () => {
    const projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'peon-pet-cca-sub-'));
    const subDir = path.join(projectsRoot, 'proj', SESSION_ID, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const fp = path.join(subDir, 'agent-ag-finished.jsonl');

    const realFsWatcher = createFsActivityWatcher();
    const hookListener = { registerAgent: jest.fn(), start: jest.fn(), stop: jest.fn(), port: 0 };
    // 500ms idle timeout (instead of the production 5s) so ~8s spans the
    // same number of idle -> teardown -> rediscovery cycles (~5, at idle +
    // the 1s scan interval each) that ~30s would at production values.
    const adapter = createClaudeCodeAdapter({ fsWatcher: realFsWatcher, hookListener, projectsDir: projectsRoot, idleTimeoutMs: 500 });
    const events = collect(adapter);
    await realFsWatcher.start();

    fs.writeFileSync(fp, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } }) + '\n');
    await new Promise((r) => setTimeout(r, 8000));
    await realFsWatcher.stop();
    adapter.stop();

    expect(events.filter((e) => e.type === 'subagent.start' && e.agentId === 'ag-finished')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'subagent.stop' && e.agentId === 'ag-finished')).toHaveLength(1);
  }, 15000);
});

// ─── Idle backstop is in-flight-tool aware ───────────────────────────────

describe('idle backstop — a sub-agent with an outstanding tool call is busy, not finished', () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  test('hook-sourced in-flight tool: no backstop stop while outstanding; stop follows once it completes', async () => {
    const { adapter, subagentRegistration, hookHandler } = setup({ idleTimeoutMs: 100 });
    const events = collect(adapter);
    subagentRegistration.onNewContent(subagentFilePath('ag-busy'), line({ x: 1 }), { isStartup: false });
    hookHandler({ hook_event_name: 'PreToolUse', session_id: SESSION_ID, agent_id: 'ag-busy', tool_use_id: 'tu-long' });
    subagentRegistration.onIdle(subagentFilePath('ag-busy'));
    await wait(350);
    expect(events.some((e) => e.type === 'subagent.stop')).toBe(false);

    hookHandler({ hook_event_name: 'PostToolUse', session_id: SESSION_ID, agent_id: 'ag-busy', tool_use_id: 'tu-long' });
    await wait(250);
    expect(events.filter((e) => e.type === 'subagent.stop' && e.agentId === 'ag-busy')).toHaveLength(1);
    adapter.stop();
  });

  test('file-sourced in-flight tool (sub-agent transcript tool_use with no tool_result yet) also defers the backstop', async () => {
    const { adapter, subagentRegistration } = setup({ idleTimeoutMs: 100 });
    const events = collect(adapter);
    subagentRegistration.onNewContent(
      subagentFilePath('ag-file-busy'),
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-f', name: 'Bash', input: {} }] } }),
      { isStartup: false },
    );
    subagentRegistration.onIdle(subagentFilePath('ag-file-busy'));
    await wait(300);
    expect(events.some((e) => e.type === 'subagent.stop')).toBe(false);

    subagentRegistration.onNewContent(
      subagentFilePath('ag-file-busy'),
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-f' }] } }),
      { isStartup: false },
    );
    subagentRegistration.onIdle(subagentFilePath('ag-file-busy'));
    expect(events.filter((e) => e.type === 'subagent.stop')).toHaveLength(1);
    adapter.stop();
  });

  test('a tool that never completes still resolves to a backstop stop after the hard upper bound', async () => {
    const { adapter, subagentRegistration, hookHandler } = setup({ idleTimeoutMs: 100, subagentMaxBusyMs: 400 });
    const events = collect(adapter);
    subagentRegistration.onNewContent(subagentFilePath('ag-killed'), line({ x: 1 }), { isStartup: false });
    hookHandler({ hook_event_name: 'PreToolUse', session_id: SESSION_ID, agent_id: 'ag-killed', tool_use_id: 'tu-forever' });
    subagentRegistration.onIdle(subagentFilePath('ag-killed'));
    await wait(200);
    expect(events.some((e) => e.type === 'subagent.stop')).toBe(false);
    await wait(500);
    expect(events.filter((e) => e.type === 'subagent.stop' && e.agentId === 'ag-killed')).toHaveLength(1);
    adapter.stop();
  });

  // Mirrors the main session's own protection: a long text-only reply with
  // no tool call keeps the main session's dot hot via activity.seen
  // (lib/claude-code-adapter.js#_handleAssistant + main.js's
  // markSessionActive), not just via an outstanding tool. A sub-agent
  // generating a long reply has no outstanding tool either, but Claude
  // Code still reports it via periodic agent_progress records in the
  // PARENT session's transcript — a signal this adapter already captures
  // into _subagentStatus (_markSubagentLive, called from _handleProgress)
  // but, before this fix, never consulted when deciding whether to stop.
  test('a recent agent_progress record (no in-flight tool) also defers the backstop, same as the main session\'s activity.seen', async () => {
    const { adapter, subagentRegistration, sessionRegistration } = setup({ idleTimeoutMs: 100, subagentMaxBusyMs: 300 });
    const events = collect(adapter);
    subagentRegistration.onNewContent(subagentFilePath('ag-progress'), line({ x: 1 }), { isStartup: false });
    sessionRegistration.onNewContent(
      sessionFilePath(),
      line({ type: 'progress', parentToolUseID: 'ag-progress', data: { type: 'agent_progress' } }),
      { isStartup: false },
    );
    subagentRegistration.onIdle(subagentFilePath('ag-progress'));
    await wait(200);
    expect(events.some((e) => e.type === 'subagent.stop')).toBe(false);
    await wait(300);
    expect(events.filter((e) => e.type === 'subagent.stop' && e.agentId === 'ag-progress')).toHaveLength(1);
    adapter.stop();
  });
});

// ─── Cross-source dedupe for one-shot events ─────────────────────────────

describe('correlation — one-shot events reported by both hook and file fire once', () => {
  const turnDuration = line({ type: 'system', subtype: 'turn_duration' });
  const failedResult = (id) => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true }] } });

  test('Stop hook + transcript turn_duration for the same turn produce one turn.end (either order)', () => {
    const a = setup();
    const eventsA = collect(a.adapter);
    a.hookHandler({ hook_event_name: 'Stop', session_id: SESSION_ID });
    a.sessionRegistration.onNewContent(sessionFilePath(), turnDuration, { isStartup: false });
    expect(eventsA.filter((e) => e.type === 'turn.end')).toHaveLength(1);

    const b = setup();
    const eventsB = collect(b.adapter);
    b.sessionRegistration.onNewContent(sessionFilePath(), turnDuration, { isStartup: false });
    b.hookHandler({ hook_event_name: 'Stop', session_id: SESSION_ID });
    expect(eventsB.filter((e) => e.type === 'turn.end')).toHaveLength(1);
  });

  test('two genuinely separate turns from the same source are both reported', () => {
    const { adapter, sessionRegistration, hookHandler } = setup();
    const events = collect(adapter);
    sessionRegistration.onNewContent(sessionFilePath(), turnDuration, { isStartup: false });
    sessionRegistration.onNewContent(sessionFilePath(), turnDuration, { isStartup: false });
    hookHandler({ hook_event_name: 'Stop', session_id: SESSION_ID_2 });
    hookHandler({ hook_event_name: 'Stop', session_id: SESSION_ID_2 });
    expect(events.filter((e) => e.type === 'turn.end' && e.sessionId === SESSION_ID)).toHaveLength(2);
    expect(events.filter((e) => e.type === 'turn.end' && e.sessionId === SESSION_ID_2)).toHaveLength(2);
  });

  test('PostToolUseFailure hook + transcript is_error for the same toolUseId produce one tool.failed (either order)', () => {
    const { adapter, sessionRegistration, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler({ hook_event_name: 'PostToolUseFailure', session_id: SESSION_ID, tool_use_id: 'tf-1' });
    sessionRegistration.onNewContent(sessionFilePath(), failedResult('tf-1'), { isStartup: false });
    sessionRegistration.onNewContent(sessionFilePath(), failedResult('tf-2'), { isStartup: false });
    hookHandler({ hook_event_name: 'PostToolUseFailure', session_id: SESSION_ID, tool_use_id: 'tf-2' });
    sessionRegistration.onNewContent(sessionFilePath(), failedResult('tf-3'), { isStartup: false });
    const failed = events.filter((e) => e.type === 'tool.failed').map((e) => e.toolUseId);
    expect(failed).toEqual(['tf-1', 'tf-2', 'tf-3']);
  });
});

describe('native hook mapping — Notification', () => {
  test('a permission_prompt Notification emits permission.required', () => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler({ hook_event_name: 'Notification', session_id: SESSION_ID, notification_type: 'permission_prompt', message: 'Claude needs your permission' });
    expect(events).toEqual([{ type: 'permission.required', sessionId: SESSION_ID }]);
  });

  test.each(['idle_prompt', 'auth_success', 'elicitation_dialog', undefined])('a %s Notification emits nothing', (notificationType) => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler({ hook_event_name: 'Notification', session_id: SESSION_ID, notification_type: notificationType });
    expect(events).toEqual([]);
  });

  test('a PermissionRequest followed by its permission_prompt Notification produces one permission.required', () => {
    const { adapter, hookHandler } = setup();
    const events = collect(adapter);
    hookHandler({ hook_event_name: 'PermissionRequest', session_id: SESSION_ID, tool_name: 'Bash' });
    hookHandler({ hook_event_name: 'Notification', session_id: SESSION_ID, notification_type: 'permission_prompt' });
    expect(events.filter((e) => e.type === 'permission.required')).toHaveLength(1);
  });
});

// ─── Every emitted event conforms to the common vocabulary's shape ─────────

describe('emitted events conform to isValidEvent', () => {
  test('every event emitted across both sources passes isValidEvent', () => {
    const { adapter, sessionRegistration, subagentRegistration, hookHandler } = setup();
    const events = collect(adapter);

    sessionRegistration.onNewContent(sessionFilePath(), '', { isStartup: true });
    sessionRegistration.onNewContent(
      sessionFilePath(),
      lines(
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true }] } },
        { type: 'progress', parentToolUseID: 'ptool-1', data: { type: 'agent_progress' } },
        { type: 'system', subtype: 'turn_duration' },
      ),
      { isStartup: false },
    );
    subagentRegistration.onNewContent(subagentFilePath('ag1'), line({ cwd: '/a' }), { isStartup: false });
    hookHandler({ hook_event_name: 'SubagentStop', session_id: SESSION_ID, agent_id: 'ag1', agent_type: 'explore' });
    subagentRegistration.onIdle(subagentFilePath('ag2'));

    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(isValidEvent(event)).toBe(true);
    }
  });
});
