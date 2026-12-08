'use strict';

/**
 * Computes a pet window's final on-screen size from one variant's
 * density-adjusted display size, applying:
 * - `marginX`/`marginY`: the border's frame margin on each axis, already
 *   in density-adjusted pixel space (i.e. divided by render_density — see
 *   lib/ceap-manifest.js's resolvePack, which attaches this as
 *   `displayMargin: {x, y}` on the resolved borders asset). Both 0 when
 *   no border is active. A border's frame ring is rarely the same
 *   thickness on both axes, so these are independent. The window grows by
 *   the margin on each side; the sprite itself always renders at its
 *   exact displayWidth/displayHeight, never shrunk to make room for a
 *   frame.
 * - `scale`: the size multiplier for *this* window. For the main window
 *   this is the user's global size preference (--scale / config "scale");
 *   for a sub-agent window it's the independently-configured
 *   `subAgentWindowScale` — the caller (main.js's windowSizeForVariant,
 *   renderer/app.mjs's onVariantChanged) is responsible for picking the
 *   right one and passing it here. This function itself no longer treats
 *   sub-agent sizing as a fixed fraction of the main scale — a sub-agent's
 *   on-screen size must never be coupled to `main_window_scale`, only to
 *   its own `subAgentWindowScale` (see docs/superpowers/plans/
 *   2026-12-07-subagent-layout-polar-chain.md's design constraints).
 *
 * Margins are added *before* scale is applied, so a border's on-screen
 * thickness scales right along with everything else — doubling `scale`
 * doubles the margin in actual on-screen pixels too, not just the sprite.
 *
 * `opts.subAgent` is still accepted (callers pass it unconditionally so
 * they don't need two call shapes) but no longer affects the computed
 * size — it used to apply a hardcoded 0.5x on top of `scale`, which is
 * exactly the main/sub-agent scale coupling the design forbids. Kept as a
 * no-op rather than removed from every call site, to keep this fix's diff
 * minimal.
 *
 * @param {{displayWidth: number, displayHeight: number}} variant
 * @param {{marginX?: number, marginY?: number, scale?: number, subAgent?: boolean}} [opts]
 * @returns {{width: number, height: number}}
 */
function computeWindowSize(variant, opts = {}) {
  const marginX = opts.marginX ?? 0;
  const marginY = opts.marginY ?? 0;
  const mult = opts.scale ?? 1;
  return {
    width: (variant.displayWidth + 2 * marginX) * mult,
    height: (variant.displayHeight + 2 * marginY) * mult,
  };
}

module.exports = { computeWindowSize };
