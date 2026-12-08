# Custom Sub-Agent Position Override

**Status:** Superseded and dropped — see `docs/superpowers/specs/2026-12-07-subagent-layout-polar-chain-design.md`. Drag-to-reposition is out of scope entirely now; customization happens by hand-editing a layout file, the same way a pet pack is customized. No override mechanism, no live-saved working copy.

**Date:** 2026-12-04 (drafted inline as §6 of
`2026-09-25-radial-subagent-pets-design.md`, split into its own spec so
it composes with either automatic layout rather than being
radial-specific).

## §0: Dependency — pick a base layout mode first

This spec is a cross-cutting override, not a layout mode of its own. It
needs one of the two peer layout specs implemented first, since
"slot" (the persistence key, below) is only a meaningful concept once
one of them defines what a slot is:

- `2026-09-25-radial-subagent-pets-design.md` — 6 clock-face slots
  around the main window.
- `2026-12-04-linear-subagent-layout.md` — 3 slots in a line extending
  from one side of the main window.

## Context: the bug this depends on (already fixed)

Dragging a sub-agent window used to hijack the **main** window instead
of doing anything to the sub-agent: `renderer/app.mjs`'s
`pointerdown`/`pointerup` canvas listeners are wired unconditionally in
every window, and `lib/window-manager.js`'s hover-tracking toggles
`ignoreMouseEvents` off for any window the cursor is over, including
sub-agents — so clicking one genuinely fired a real `pointerdown`
there. But `main.js`'s `drag-start`/`drag-stop` IPC handlers hardcoded
the WindowManager key as `'main'` regardless of which window's
`event.sender` actually sent the event, so the main window got dragged
and stuck (its own renderer never saw a matching `pointerdown`, so the
real mouseup never matched a pending drag there, and `drag-stop` was
never sent). Fixed by resolving `event.sender` to the correct key.
With that fixed, a sub-agent drag attempt today correctly no-ops at
`WindowManager`'s `isDraggable: false` guard for sub-agent state — the
feature below is about flipping that to `true` and making the result
stick.

## Design

**Positions are relative to the main window, not absolute screen
coordinates** — both layout specs already compute positions from the
main window's live bounds (so dragging main carries sub-agents with
it); a custom override has to follow the same convention, or it would
stop tracking main the moment main moves.

**Persistence is slot-keyed, not session-keyed** — a real Task-tool
subagent gets a fresh session ID every spawn, so the only thing stable
across spawns is which slot (index into whichever layout mode's slot
count — 6 for radial, 3 for linear) it's currently occupying. The
override is a property of the slot, not of any particular subagent's
identity: it persists even when a different subagent later occupies
that same slot.

- `createSubAgentWindowState(..., { isDraggable: true })`.
- New config field `subAgentSlotOverrides` — an array, each entry
  `null` (no override, use the active layout's formula) or `{ dx, dy
  }`, an offset from the main window's current `(x, y)` — **not** the
  absolute position the active layout would otherwise compute. Saved
  via the existing `wm.on('drag-ended', ...)` path (`main.js:55`),
  keyed by the sub-agent's *current slot index* at drop time.
- **Open question, not resolved here:** array length. Radial has 6
  slots, linear has 3 — if a user switches layout modes, does
  `subAgentSlotOverrides` need to be sized/keyed per-mode (e.g.
  `{ radial: [...6], linear: [...3] }`), or is a single flat array of
  6 fine, with linear mode only ever touching indices 0–2? Decide once
  both layout specs are actually implemented and a mode-switch exists
  to test against.
- Whichever layout's `repositionSubAgentWindows()`-equivalent computes
  slot positions checks `subAgentSlotOverrides[slot]` first; if
  present, position is `{ x: mainX + dx, y: mainY + dy }` instead of
  that layout's own formula — still recomputed on every main-window
  `move` the same way the base layout already requires.
- CLI surface, following the same get-if-no-arg/set-if-arg pattern as
  `peon-pet border`/`corner`/`scale` (`lib/cli/settings.js`): something
  like `peon-pet subagent-slot <n>` (print current override or
  "auto"), `peon-pet subagent-slot <n> <dx>,<dy>` (set), `peon-pet
  subagent-slot <n> auto` (clear back to the active layout's formula).
  Exact command shape TBD when this is picked up.
- **Open question, not resolved here:** bounds sanity (a custom offset
  could put a sub-agent off-screen after a display change) — neither
  layout spec has such a guard today either, so decide whether to add
  it for all three (radial, linear, custom) at once or none.

## Testing

- Unit: given a slot override and a main-window position, the computed
  sub-agent position is `main + offset`, not the active layout's
  formula; clearing the override falls back to that formula again.
- Manual: drag a sub-agent to a custom spot, drag the main window,
  confirm the custom-positioned sub-agent moves with it at the same
  relative offset; have that slot's subagent despawn and a new one take
  the same slot, confirm the new one spawns at the saved custom spot,
  not the active layout's default position.
