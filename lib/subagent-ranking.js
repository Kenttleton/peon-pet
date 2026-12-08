'use strict';

// Ranking and window reconciliation for known sub-agents.

// Returns up to maxSlots keys, most recently active first.
// Stable on exact ties: preserves the relative order of entries.
function rankSubagents(entries, maxSlots) {
  return entries
    .slice()
    .sort((a, b) => b.lastActivity - a.lastActivity)
    .slice(0, Math.max(0, maxSlots))
    .map(e => e.key);
}

// Diffs currently windowed keys against the ranked set.
function reconcileSubagentWindows(currentWindowKeys, rankedKeys) {
  const current = new Set(currentWindowKeys);
  const ranked = new Set(rankedKeys);
  return {
    toCreate: rankedKeys.filter(k => !current.has(k)),
    toDestroy: currentWindowKeys.filter(k => !ranked.has(k)),
  };
}

module.exports = { rankSubagents, reconcileSubagentWindows };
