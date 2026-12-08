'use strict';

// Resolves a pre-validated sub-agent layout (see lib/subagent-layout-file.js)
// into pixel positions and z-indices, one per slot, in the layout's original
// array order. Trusts its input is already valid — no cycle detection here;
// see docs/superpowers/specs/2026-12-07-subagent-layout-polar-chain-design.md
// for the placement formula and resolution algorithm this implements.

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

function resolveSlotPositions(layout, { mainBounds, subSize }) {
  const slots = layout.slots;
  const mainRadius = mainBounds.width / 2;
  const subRadius = subSize.width / 2;
  const mainCenter = {
    x: mainBounds.x + mainBounds.width / 2,
    y: mainBounds.y + mainBounds.height / 2,
  };

  const resolved = new Array(slots.length);

  function resolve(i) {
    if (i === -1) {
      return { center: mainCenter, z: 0 };
    }
    if (resolved[i]) {
      return resolved[i];
    }
    const slot = slots[i];
    const parent = resolve(slot.relativeTo);
    const touchingDistance = (slot.relativeTo === -1 ? mainRadius : subRadius) + subRadius;
    const radiusPx = touchingDistance + (slot.offset.stepCount - 1) * (2 * subRadius);
    const angleRad = toRadians(slot.offset.angleDeg);
    const center = {
      x: parent.center.x + radiusPx * Math.sin(angleRad),
      y: parent.center.y - radiusPx * Math.cos(angleRad),
    };
    const result = { center, z: parent.z + slot.offset.zIndex };
    resolved[i] = result;
    return result;
  }

  for (let i = 0; i < slots.length; i++) {
    resolve(i);
  }

  return resolved.map(({ center, z }) => ({
    topLeftX: center.x - subSize.width / 2,
    topLeftY: center.y - subSize.height / 2,
    z,
  }));
}

module.exports = {
  resolveSlotPositions,
};
