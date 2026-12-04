# Session Dot Pulse Animation

**Status:** TODO — backlog, not started. No urgency; filed so the gap doesn't get rediscovered as a mystery regression later.

**Date:** 2026-12-04

## Problem

Before the Three.js → PixiJS renderer rewrite, a hot session's dot pulsed —
alpha driven by a sine wave (`renderer-player-rewrite-design.md`'s own
porting notes: "Directly animate `dotSprite.alpha`/`.tint` each tick with
the same `(sin(time * 0.003 + i) + 1) / 2` formula — no shader"). That
intent is still recorded in `renderer/app.mjs`'s comment above the dot
graphics setup:

```js
// --- Session dots: real PIXI.Graphics circles, positioned/colored from
// player.js's pure computeDotLayout/hitTestDot (no custom GLSL — the pulse
// is animated via .alpha each tick instead of a shader, per the spec's
// stated design). ...
```

but it was never actually wired up. `redrawDots()` (`renderer/app.mjs`) does
a flat `.fill()` with no time-based modulation, and `app.ticker.add(...)`
only calls `player.tick(ticker.deltaMS)` — nothing touches `dotGraphics[i]`
per frame. The README was updated (2026-12-04) to describe dots as static
("bright green" / "dim green" / "gray") to match current behavior, rather
than leave a stale claim of a pulse that doesn't exist.

## Goal

Restore the pulsing effect for **hot** (active) dots only, so an
at-a-glance active session is visually distinguishable from a static warm
or cold one, matching the pre-rewrite design.

## Sketch (not a committed design — revisit when picked up)

- In `app.ticker.add`, alongside `player.tick(...)`, recompute each hot
  dot's alpha: `g.alpha = (Math.sin(elapsedMs * 0.003 + i) + 1) / 2`
  (per-dot phase offset `i` so multiple hot dots don't pulse in lockstep).
- Only hot dots pulse; warm/cold stay at a fixed alpha, consistent with the
  "active vs. idle vs. cold" visual language already established.
- Needs a running elapsed-time accumulator in `app.mjs` (or reuse
  `ticker.lastTime`) — `player.js` itself stays Pixi-injection-testable per
  the renderer-rewrite plan's global constraints, so this likely lives in
  `app.mjs`, not `player.mjs`, same as today's dot color/position logic.
- Note per the 2026-12-04 session-dot timeout work: hot/warm/cold are now
  mutually exclusive fields on each session (`lib/session-tracker.js`), so
  gating the pulse on `dot.hot` is a direct, unambiguous check.

## Non-goals

- Pack-level customization of the pulse itself (speed, whether it pulses
  at all) — out of scope unless a pack author asks for it. Per-pack
  `dot_colors` already lets a pack recolor hot/warm/cold; the pulse motion
  is app-wide chrome, not pack-authored content.
