# Linear Sub-Agent Layout

**Status:** Superseded — see `docs/superpowers/specs/2026-12-07-subagent-layout-polar-chain-design.md`. The fixed-corner-stack-vs-main-window problem this doc identified still stands, but the shared-vs-fixed-angle placement model here was replaced by a data-only, chain-relative polar format.

**Date:** 2026-12-04

## Problem

Today's `repositionSubAgentWindows()` (`main.js:296-306`) stacks
sub-agent windows vertically from a **fixed screen point**
(`height - SUB_AGENT_BASE_Y_OFFSET`, `x: 20`) — not actually anchored
to the main window's position at all. It only *looks* attached to the
main pet because both default to the bottom-left corner; drag the main
window elsewhere and the sub-agent stack stays behind.

`2026-09-25-radial-subagent-pets-design.md` already proposes a fix: 6
clock-face slots computed relative to the main window's live bounds.
This spec is a **simpler peer alternative** to that — a straight line
of sub-agents extending from one side of the main window, for anyone
who wants something less busy than a 6-slot radial ring, or as the
simpler of two implementable options.

## Goals

- Up to **3** sub-agent windows arranged in a straight line, each
  spaced `subAgentMargin` px apart (the same config field the radial
  spec introduces — `lib/config-manager.js` already has it, default
  12px; see `2026-09-25-radial-subagent-pets-design.md` §5), extending
  outward from the main window along **one of the 4 cardinal
  directions** (up, down, left, or right).
- Positions relative to the main window's live bounds, same
  requirement as radial — dragging main carries the line of sub-agents
  with it.
- Composes with `2026-12-04-custom-subagent-position-override.md` the
  same way radial does — a user can drag an individual linear-mode
  sub-agent to a custom spot on top of this layout.

## Non-goals

- Not a replacement for radial — these are two alternative layout
  modes; see "Mode selection" below for the open question of how a
  user picks one.
- Same non-goals as the radial spec: no change to the dot-on-main-pet
  system, no change to tooltip positioning, no mirroring of main-pet
  reactions onto sub-agents.

## Design

### Shared with the radial spec (not re-specified here)

- **§1 (activity tracking)** and **§4 (despawn fix)** from
  `2026-09-25-radial-subagent-pets-design.md` are mode-agnostic —
  they govern *which* subagents have windows at all, independent of
  where those windows are placed. This spec doesn't change either.
- **§2 (ranking)** is reused with one change: cap at **3** slots
  instead of 6, matching this mode's 3-in-a-line goal. Same tier order
  (`reacting > active > sleeping`, recency within a tier), same
  create/destroy-on-rank-change behavior — only `MAX_SUB_AGENT_WINDOWS`
  differs per mode.

### Placement math (replaces radial §3 for this mode)

```
cx = mainX + mainWidth / 2
cy = mainY + mainHeight / 2
```

For direction `right` (slot index `i` = 0, 1, 2, rank order):
```
x[i] = mainX + mainWidth + subAgentMargin + i * (subWidth + subAgentMargin)
y[i] = cy - subHeight / 2
```
`left`, `up`, `down` mirror this along the other axis/sign — extending
outward from the opposite edge, centered on the main window's
perpendicular midpoint, same `subAgentMargin` spacing between
consecutive sub-agents and between the main window and the first one.

`subWidth`/`subHeight` come from the same `computeWindowSize(variant,
{ scale, subAgent: true })` the radial spec reuses — no change needed
there.

### Open question: direction selection

Not resolved here — needs a decision before implementation:

- Is the cardinal direction user-configurable (e.g. a config field
  `subAgentLineDirection: 'up'|'down'|'left'|'right'`), or
  auto-selected based on available screen space (e.g. pick whichever
  direction has the most room between the main window and the nearest
  screen edge, recomputed if the main window moves near an edge)?
- If auto-selected, does it ever change direction while subagents are
  already visible (a layout "flip" as the main window is dragged near
  an edge), or lock in at first spawn and stay until all 3 slots are
  empty again?
- **Mode selection** (linear vs. radial) itself is also an open
  question shared with the radial spec: likely a config field (e.g.
  `subAgentLayout: 'linear'|'radial'`), default TBD. Neither spec
  commits to one yet.

## Testing

- Unit: placement formula for all 3 slots, for each of the 4
  directions (given main bounds + slot index → expected x/y).
- Unit: ranking capped at 3 (reuses radial §2's test approach with the
  cap changed).
- Manual: drag main window, confirm the line of sub-agents stays
  attached and correctly spaced; spawn >3 concurrent sub-agents and
  confirm correct top-3 selection/swapping as activity changes.
