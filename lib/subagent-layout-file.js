'use strict';

const fs = require('fs');
const path = require('path');

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// Walks slot `index`'s relativeTo chain back to -1 (main), accumulating
// zIndex along the way. Used for both rule 5 (cycle/disconnection — a
// chain that revisits a node before reaching -1 is either a cycle or part
// of a component disconnected from main, which look identical from the
// chain-walk's perspective) and rule 6 (resolved z). Returns
// { reachedMain, resolvedZ, cycle } — resolvedZ is only meaningful when
// reachedMain is true.
function walkChain(slots, index) {
  const visited = new Set();
  let current = index;
  let resolvedZ = 0;
  while (current !== -1) {
    if (visited.has(current)) {
      return { reachedMain: false, resolvedZ: 0, cycle: true };
    }
    visited.add(current);
    const slot = slots[current];
    if (!slot || !isPlainObject(slot.offset) || typeof slot.offset.zIndex !== 'number') {
      // Malformed slot — bail out of this chain walk; other rules will
      // have already flagged the structural problem.
      return { reachedMain: false, resolvedZ: 0, cycle: false };
    }
    resolvedZ += slot.offset.zIndex;
    current = slot.relativeTo;
  }
  return { reachedMain: true, resolvedZ, cycle: false };
}

function validateLayout(layout) {
  if (!isPlainObject(layout)) {
    return ['layout must be an object'];
  }

  const errors = [];

  if (!Array.isArray(layout.slots) || layout.slots.length === 0) {
    errors.push('slots is required and must be a non-empty array');
    return errors;
  }

  const slots = layout.slots;

  slots.forEach((slot, index) => {
    if (!isPlainObject(slot)) {
      errors.push(`slots[${index}] must be an object`);
      return;
    }
    const { relativeTo } = slot;
    if (!Number.isInteger(relativeTo) || relativeTo < -1 || relativeTo > slots.length - 1) {
      errors.push(`slots[${index}].relativeTo must be an integer in [-1, ${slots.length - 1}]`);
    } else if (relativeTo === index) {
      errors.push(`slots[${index}].relativeTo must not reference itself`);
    }

    if (!isPlainObject(slot.offset) || !(typeof slot.offset.stepCount === 'number' && slot.offset.stepCount > 0)) {
      errors.push(`slots[${index}].offset.stepCount must be a number > 0`);
    }

    // Checked directly (not just inferred from the chain-walk below) so a
    // malformed angleDeg is named for what it is instead of producing NaN
    // positions downstream in the resolver, and a malformed zIndex is
    // named instead of surfacing only as a confusing "chain is
    // disconnected from main" error from walkChain's bail-out.
    if (!isPlainObject(slot.offset) || typeof slot.offset.angleDeg !== 'number' || !Number.isFinite(slot.offset.angleDeg) || slot.offset.angleDeg < 0 || slot.offset.angleDeg > 360) {
      errors.push(`slots[${index}].offset.angleDeg must be a finite number in [0, 360]`);
    }

    if (!isPlainObject(slot.offset) || !Number.isInteger(slot.offset.zIndex)) {
      errors.push(`slots[${index}].offset.zIndex must be an integer`);
    }
  });

  if (!slots.some((slot) => isPlainObject(slot) && slot.relativeTo === -1)) {
    errors.push('at least one slot must have relativeTo === -1 (reference main)');
  }

  slots.forEach((slot, index) => {
    const { reachedMain, resolvedZ, cycle } = walkChain(slots, index);
    if (!reachedMain) {
      errors.push(
        cycle
          ? `slots[${index}].relativeTo chain contains a cycle and never reaches main (-1)`
          : `slots[${index}].relativeTo chain is disconnected from main (-1)`
      );
      return;
    }
    if (resolvedZ === 0) {
      errors.push(`slots[${index}]'s resolved z (relative to main) must not be 0`);
    }
  });

  return errors;
}

function loadLayoutFromDir(dir, name) {
  const layoutPath = path.join(dir, name + '.json');
  let raw;
  try {
    raw = fs.readFileSync(layoutPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let layout;
  try {
    layout = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${layoutPath}: ${err.message}`);
  }
  const errors = validateLayout(layout);
  if (errors.length > 0) {
    throw new Error(`Invalid sub-agent layout at ${layoutPath}:\n  - ${errors.join('\n  - ')}`);
  }
  return layout;
}

module.exports = {
  validateLayout,
  loadLayoutFromDir,
};
