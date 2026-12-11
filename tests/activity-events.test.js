const { EVENT_TYPES, isValidEvent } = require('../lib/activity-events');

describe('isValidEvent', () => {
  test('accepts a minimal valid event', () => {
    expect(isValidEvent({ type: 'session.start', sessionId: 'abc' })).toBe(true);
  });
  test('accepts an event with agentId and toolUseId', () => {
    expect(isValidEvent({ type: 'tool.start', sessionId: 'abc', agentId: 'agent-1', toolUseId: 'tool-1' })).toBe(true);
  });
  test('accepts a numeric timestamp and rejects a non-numeric one', () => {
    expect(isValidEvent({ type: 'state.sync', sessionId: 'abc', timestamp: 1700000000000 })).toBe(true);
    expect(isValidEvent({ type: 'state.sync', sessionId: 'abc', timestamp: 'yesterday' })).toBe(false);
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
