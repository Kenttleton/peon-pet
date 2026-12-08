const { rankSubagents, reconcileSubagentWindows } = require('../lib/subagent-ranking');

test('rankSubagents returns empty array for empty entries', () => {
  expect(rankSubagents([], 3)).toEqual([]);
});

test('rankSubagents orders by lastActivity descending', () => {
  const entries = [{ key: 'a', lastActivity: 100 }, { key: 'b', lastActivity: 300 }, { key: 'c', lastActivity: 200 }];
  expect(rankSubagents(entries, 3)).toEqual(['b', 'c', 'a']);
});

test('rankSubagents caps at maxSlots', () => {
  const entries = [{ key: 'a', lastActivity: 100 }, { key: 'b', lastActivity: 300 }, { key: 'c', lastActivity: 200 }];
  expect(rankSubagents(entries, 2)).toEqual(['b', 'c']);
});

test('rankSubagents returns empty array when maxSlots is 0', () => {
  const entries = [{ key: 'a', lastActivity: 100 }];
  expect(rankSubagents(entries, 0)).toEqual([]);
});

test('rankSubagents preserves input order on exact ties', () => {
  const entries = [{ key: 'first', lastActivity: 500 }, { key: 'second', lastActivity: 500 }];
  expect(rankSubagents(entries, 2)).toEqual(['first', 'second']);
});

test('rankSubagents preserves relative order for a tie among 2 of 3 entries', () => {
  const entries = [
    { key: 'a', lastActivity: 500 },
    { key: 'b', lastActivity: 500 },
    { key: 'c', lastActivity: 900 },
  ];
  expect(rankSubagents(entries, 3)).toEqual(['c', 'a', 'b']);
});

test('reconcileSubagentWindows: both empty', () => {
  expect(reconcileSubagentWindows([], [])).toEqual({ toCreate: [], toDestroy: [] });
});

test('reconcileSubagentWindows: new rank entry not yet windowed', () => {
  expect(reconcileSubagentWindows([], ['a'])).toEqual({ toCreate: ['a'], toDestroy: [] });
});

test('reconcileSubagentWindows: windowed entry fell out of rank', () => {
  expect(reconcileSubagentWindows(['a'], [])).toEqual({ toCreate: [], toDestroy: ['a'] });
});

test('reconcileSubagentWindows: unchanged entries are in neither list', () => {
  expect(reconcileSubagentWindows(['a', 'b'], ['a', 'b'])).toEqual({ toCreate: [], toDestroy: [] });
});

test('reconcileSubagentWindows: simultaneous promotion and demotion', () => {
  expect(reconcileSubagentWindows(['a', 'b'], ['b', 'c'])).toEqual({ toCreate: ['c'], toDestroy: ['a'] });
});
