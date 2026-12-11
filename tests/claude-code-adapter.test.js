'use strict';

const path = require('path');
const { createClaudeCodeAdapter } = require('../lib/claude-code-adapter');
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
// them — this is how tests drive the adapter without any real file I/O or
// HTTP server, matching how Task 1's fs watcher and Task 2's hook listener
// actually invoke an adapter (direct callback / direct handler call).
function setup() {
  const fsWatcher = { watch: jest.fn(), unwatch: jest.fn(), start: jest.fn(), stop: jest.fn() };
  const hookListener = { registerAgent: jest.fn(), start: jest.fn(), stop: jest.fn(), port: 0 };
  const adapter = createClaudeCodeAdapter({ fsWatcher, hookListener });
  const registration = fsWatcher.watch.mock.calls[0][0];
  const hookCall = hookListener.registerAgent.mock.calls.find((c) => c[0] === 'claude-code');
  const hookHandler = hookCall && hookCall[1];
  return { adapter, fsWatcher, hookListener, registration, hookHandler };
}

function collect(adapter) {
  const events = [];
  adapter.on('activity-event', (e) => events.push(e));
  return events;
}

// ─── Construction / wiring ───────────────────────────────────────────────────

describe('construction', () => {
  test('registers exactly one watch for the Claude Code projects root, with a glob matching .jsonl files recursively', () => {
    const { registration } = setup();
    expect(registration.root).toContain('.claude');
    expect(registration.root.endsWith('projects') || registration.root.includes(`${path.sep}projects`)).toBe(true);
    expect(typeof registration.glob).toBe('string');
    expect(registration.glob).toContain('.jsonl');
    expect(typeof registration.idleTimeoutMs).toBe('number');
    expect(typeof registration.onNewContent).toBe('function');
    expect(typeof registration.onIdle).toBe('function');
  });

  test('registers a hook handler under the "claude-code" tag', () => {
    const { hookHandler } = setup();
    expect(typeof hookHandler).toBe('function');
  });
});

// ─── Step 1: content-parsing behaviors (ported from jsonl-watcher.js) ────────

describe('content parsing — turn.end (was Stop)', () => {
  test('a system/turn_duration record emits turn.end', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
      sessionFilePath(),
      line({ type: 'system', subtype: 'turn_duration' }),
      { isStartup: false },
    );
    expect(events.some((e) => e.type === 'turn.end' && e.sessionId === SESSION_ID)).toBe(true);
  });

  test('turn_duration does NOT stop an active foreground subagent', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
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
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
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
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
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
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
      sessionFilePath(),
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Here is my plan.' }] } }),
      { isStartup: false },
    );
    expect(events.some((e) => e.type === 'activity.seen' && e.sessionId === SESSION_ID)).toBe(true);
    expect(events.some((e) => e.type === 'prompt.submit')).toBe(false);
  });

  test('an assistant record with whitespace-only text does NOT emit activity.seen', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
      sessionFilePath(),
      line({ type: 'assistant', message: { content: [{ type: 'text', text: '   \n  ' }] } }),
      { isStartup: false },
    );
    expect(events.some((e) => e.type === 'activity.seen')).toBe(false);
  });

  test('an assistant record with both tool_use and text emits tool.start but not an extra activity.seen', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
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
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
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
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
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
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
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
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
      sessionFilePath(),
      line({ type: 'progress', toolUseID: 'tuse-fallback', data: { type: 'agent_progress' } }),
      { isStartup: false },
    );
    expect(events.find((e) => e.type === 'subagent.start').agentId).toBe('tuse-fallback');
  });

  test('a repeat agent_progress record for an already-started subagent emits activity.seen (tagged with that agentId) instead of a second subagent.start', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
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
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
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
    const { adapter, registration } = setup();
    expect(() => {
      registration.onNewContent(sessionFilePath(), 'not-valid-json\n', { isStartup: false });
    }).not.toThrow();
  });

  test('a record whose message.content is not an array is silently ignored', () => {
    const { adapter, registration } = setup();
    expect(() => {
      registration.onNewContent(sessionFilePath(), line({ type: 'assistant', message: { content: 'nope' } }), { isStartup: false });
    }).not.toThrow();
  });
});

describe('content parsing — startup catch-up emits state.sync (was SessionSeen / old startup SubagentStart)', () => {
  test('startup discovery of a pre-existing main session file emits state.sync, not session.start', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(sessionFilePath(), '', { isStartup: true });
    expect(events.some((e) => e.type === 'state.sync' && e.sessionId === SESSION_ID)).toBe(true);
    expect(events.some((e) => e.type === 'session.start')).toBe(false);
  });

  test('startup discovery of a pre-existing background subagent file emits state.sync tagged with agentId, not subagent.start', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(subagentFilePath('ag-startup'), '', { isStartup: true });
    const ev = events.find((e) => e.type === 'state.sync' && e.agentId === 'ag-startup');
    expect(ev).toBeDefined();
    expect(ev.sessionId).toBe(SESSION_ID);
    expect(events.some((e) => e.type === 'subagent.start')).toBe(false);
  });

  test('live (non-startup) discovery of a brand-new main session file emits session.start', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(sessionFilePath(SESSION_ID_2), '', { isStartup: false });
    expect(events.some((e) => e.type === 'session.start' && e.sessionId === SESSION_ID_2)).toBe(true);
  });

  test('live (non-startup) discovery of a brand-new background subagent file emits subagent.start', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(subagentFilePath('ag-live'), '', { isStartup: false });
    expect(events.some((e) => e.type === 'subagent.start' && e.agentId === 'ag-live')).toBe(true);
  });

  test('a background subagent file growing after discovery emits activity.seen tagged with its agentId', () => {
    const { adapter, registration } = setup();
    registration.onNewContent(subagentFilePath('ag-active'), '', { isStartup: false });
    const events = collect(adapter);
    registration.onNewContent(subagentFilePath('ag-active'), line({ cwd: '/a' }), { isStartup: false });
    expect(events.some((e) => e.type === 'activity.seen' && e.agentId === 'ag-active')).toBe(true);
  });
});

describe('content parsing — cwd threaded onto the main session\'s discovery event only', () => {
  test('a main-session record carrying cwd in the startup-scan chunk produces a state.sync event carrying that cwd', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
      sessionFilePath(),
      lines({ type: 'user', cwd: '/home/me/project', message: { content: [{ type: 'text', text: 'hi' }] } }),
      { isStartup: true },
    );
    const ev = events.find((e) => e.type === 'state.sync');
    expect(ev).toBeDefined();
    expect(ev.cwd).toBe('/home/me/project');
  });

  test('a main-session record carrying cwd in the first live-discovery chunk produces a session.start event carrying that cwd', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(
      sessionFilePath(SESSION_ID_2),
      lines({ type: 'user', cwd: '/home/me/other', message: { content: [{ type: 'text', text: 'hi' }] } }),
      { isStartup: false },
    );
    const ev = events.find((e) => e.type === 'session.start');
    expect(ev).toBeDefined();
    expect(ev.cwd).toBe('/home/me/other');
  });

  test('a main-session discovery event with no cwd in its initial chunk omits the cwd field entirely', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(sessionFilePath(), '', { isStartup: true });
    const ev = events.find((e) => e.type === 'state.sync');
    expect(ev).toBeDefined();
    expect(ev).not.toHaveProperty('cwd');
  });

  test('a background subagent file carrying cwd never gets a cwd field on its own discovery or activity events', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onNewContent(subagentFilePath('ag-cwd'), line({ cwd: '/should/not/appear' }), { isStartup: false });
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
    ['Notification', 'permission.required'],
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
    const { adapter, registration, hookHandler } = setup();
    const events = collect(adapter);

    hookHandler({ hook_event_name: 'SubagentStop', session_id: SESSION_ID, agent_id: 'ag1', agent_type: 'explore' });
    registration.onIdle(subagentFilePath('ag1'));

    expect(events.filter((e) => e.type === 'subagent.stop' && e.agentId === 'ag1')).toHaveLength(1);
  });

  test('a file-watch idle-timeout DOES emit a backstop subagent.stop if no hook-sourced one ever arrived', () => {
    const { adapter, registration, hookHandler } = setup();
    const events = collect(adapter);

    hookHandler({ hook_event_name: 'SubagentStart', session_id: SESSION_ID, agent_id: 'ag2', agent_type: 'explore' });
    registration.onIdle(subagentFilePath('ag2'));

    expect(events.some((e) => e.type === 'subagent.stop' && e.agentId === 'ag2')).toBe(true);
  });

  test('an idle-timeout firing for a main session file (not a subagent file) emits nothing', () => {
    const { adapter, registration } = setup();
    const events = collect(adapter);
    registration.onIdle(sessionFilePath());
    expect(events).toHaveLength(0);
  });
});

// ─── Every emitted event conforms to the common vocabulary's shape ─────────

describe('emitted events conform to isValidEvent', () => {
  test('every event emitted across both sources passes isValidEvent', () => {
    const { adapter, registration, hookHandler } = setup();
    const events = collect(adapter);

    registration.onNewContent(sessionFilePath(), '', { isStartup: true });
    registration.onNewContent(
      sessionFilePath(),
      lines(
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true }] } },
        { type: 'progress', parentToolUseID: 'ptool-1', data: { type: 'agent_progress' } },
        { type: 'system', subtype: 'turn_duration' },
      ),
      { isStartup: false },
    );
    registration.onNewContent(subagentFilePath('ag1'), line({ cwd: '/a' }), { isStartup: false });
    hookHandler({ hook_event_name: 'SubagentStop', session_id: SESSION_ID, agent_id: 'ag1', agent_type: 'explore' });
    registration.onIdle(subagentFilePath('ag2'));

    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(isValidEvent(event)).toBe(true);
    }
  });
});
