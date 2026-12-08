# Sub-Agent Window Layouts — Polar Chain Design

**Date:** 2026-12-07

**Status:** Design — pending approval

**Supersedes:**
- `docs/superpowers/specs/2026-09-25-radial-subagent-pets-design.md` (§3 placement math specifically — §1/§2/§4/§5's activity-tracking/ranking/despawn-fix/config-propagation content is unaffected by this doc and still applies)
- `docs/superpowers/specs/2026-12-04-linear-subagent-layout.md`
- `docs/superpowers/specs/2026-12-04-custom-subagent-position-override.md`
- `docs/superpowers/plans/2026-12-07-subagent-foundation-and-linear-layout.md` (its placement-math portions — Tasks 2 and parts of Task 5/7; Tasks 1, 3's despawn-fix-adjacent work, and the ranking/reconciliation model are unaffected and still apply, see "Relationship to the ranking/reconciliation plan" below)
- `docs/superpowers/plans/2026-12-07-radial-subagent-layout.md`
- `docs/superpowers/plans/2026-12-07-custom-subagent-position-override.md`

## Intent and why

The three specs above each hardcoded one placement shape as JS functions (`computeLinearPositions`, `computeRadialPositions`, a per-slot override). Partway through planning, the actual goal surfaced: sub-agent layouts should be **shareable, data-only files** — the same relationship CEAP packs already have to pet art, where a pack is pure `openpeon.json` data, no code, distributable by just handing someone the file. A first data-only design (fixed-but-resolved per-slot `{angleDeg, stepCount}` pairs) turned out to have a real correctness problem once worked through: it stays exact for a circle (every slot uses the same formula) but silently distorts a square or line's corners the moment `main_window_scale` and `subagent_window_scale` move independently of each other — which is exactly the normal case this whole feature exists to support. The fix that survived scrutiny: each slot is positioned *relative to another already-resolved slot* (or to main), so every geometric relationship is re-derived live from current window sizes on every render, never frozen into a number that only happens to be correct for one scale ratio.

## Goals

- Layout files are pure JSON — no code, fully shareable and inspectable, same trust model as a CEAP pack.
- A layout's shape stays exact (not approximate) under any combination of `main_window_scale` and `subagent_window_scale`, changed independently or together.
- Multiple named layouts ship bundled: `radial` (circle) and four directional lines, `linear-left`/`linear-right`/`linear-top`/`linear-bottom`.
- Customization happens the same way pet packs are customized: copy an existing layout file (or start a blank one) and hand-edit it. No in-app drag-to-reposition — that's deliberately out of scope (see Non-goals).
- Per-slot z-ordering, so a layout can intentionally place a sub-agent behind or in front of main (or another sub-agent).
- CLI vocabulary mirrors the existing `packs list`/`packs use` commands.

## Non-goals

- No arbitrary code or functions in a layout file. If a future layout genuinely can't be expressed as a slot chain, that's a new design conversation, not a reason to add a scripting hook here.
- No automatic "best fit" layout selection for a given pack. The user (or the layout author) tunes things by hand; see the accepted drift discussion below.
- No change to the dot-on-main-pet session-tracking system or tooltip positioning (unaffected, same as every prior spec in this area).
- **No drag-to-reposition sub-agent windows, no live-edited "current" layout, no `save` command.** (Decided after the builder check — see below.) Customization is done by editing a layout file directly, the same way a pet pack is customized, not through an in-app gesture. This removes an entire subsystem (drag routing to a specific sub-agent, inverse-solving a dropped pixel position back into `{relativeTo, offset}`, auto-persisting a working copy) in favor of the one editing path the app already expects users to take for every other kind of customization. Sub-agent windows stay `isDraggable: false`, same as today — this design doesn't flip that.

## Anti-goals

(Things that would make this a failure even if it technically runs.)

- A layout that looks right at one scale and visibly bows or overlaps at another, under configuration this app already allows (main and sub-agent scaling independently). This is the literal problem that killed the first data-only design — a design that reintroduces it isn't done.
- Sharing a layout requiring sharing code.
- Added complexity (a live-editable working file, a save/activate workflow, drag-to-polar inverse math) in service of a customization path the app already has a simpler answer for (copy and edit a file).

## Constraints

- Must work across packs with different native render sizes (`render_density`) — we don't control pet art, and a layout authored against one pack's proportions may not look identical against another's without retuning.
- Reuses the existing `lib/config-manager.js` CLI get/set pattern and the bundled-vs-`~/.openpeon/` storage split already established for pet packs.
- Reuses the existing `WindowManager` (register/unregister/updateState) for the actual `BrowserWindow` lifecycle — this design covers the file format and the placement math only.
- Does not change the activity-tracking/ranking/reconciliation/despawn-fix design from the superseded plans — see "Relationship to the ranking/reconciliation plan" below for exactly what carries over unchanged.

## Approaches considered

1. **Hardcoded JS function per shape** (the original three specs/plans). Rejected: not shareable without writing code, and adding a new shape means writing a new function, not authoring a file.
2. **Named generator + parameters** (`{"generator": "radial", "slots": 6}`) — JSON carries only parameters; the engine still has fixed, built-in generator functions per shape. Considered and rejected as insufficiently general: a genuinely new shape still needs new engine code, not just a new file.
3. **Pure resolved per-slot polar points**, `{angleDeg, stepCount}`, computed once per slot, each independently relative to main. Adopted for circles, where it's exact under any scale (every slot shares one formula, so they all move together). **Proven incorrect for lines/squares**: a corner slot's correct distance from main depends on the ratio between `mainRadius` and `subRadius` at authoring time; when that ratio changes at runtime (independent scale changes), the baked-in number is no longer exactly right, and the shape visibly distorts. Rejected once the magnitude and cause of the drift were worked through concretely.
4. **Chain-relative polar offsets** — a slot is anchored to either main (`relativeTo: -1`) or another already-resolved slot (`relativeTo: <index>`), and the offset itself is still the simple two-number polar pair. **Adopted.** One uniform schema for every slot (no special-casing circle vs. line), pure data, and geometrically exact under independent scaling because every relationship is resolved from *live* window sizes at render time, never frozen.

## The design, as decided

### File format

```json
{
  "name": "linear-right",
  "slots": [
    { "relativeTo": -1, "offset": { "stepCount": 1, "angleDeg": 90,  "zIndex": 1 } },
    { "relativeTo": 0,  "offset": { "stepCount": 1, "angleDeg": 180, "zIndex": 0 } },
    { "relativeTo": 0,  "offset": { "stepCount": 1, "angleDeg": 0,   "zIndex": 0 } }
  ]
}
```

- `slots.length` is the layout's slot count — there is no separate "max slots" concept; a layout with 6 entries supports 6 concurrent sub-agents, one with 3 supports 3.
- **Array order is rank/fill order** — slot 0 is where the top-ranked (most recently active) sub-agent renders, matching the existing ranking design. This is independent of the `relativeTo` graph below; a slot can be first in fill order while depending geometrically on a slot that fills later.
- **`relativeTo`** is a separate, geometric dependency pointer: `-1` means "anchored to the main window"; `0..slots.length-1` means "anchored to that other slot's own resolved position," regardless of which has a lower array index.
- **`offset.stepCount`** must be `> 0`. `1` means "touching" whatever this slot is anchored to (main's edge, or another sub-agent window's edge). Each whole increment beyond `1` adds one more sub-agent-window-diameter of distance.
- **`offset.angleDeg`** is `0`–`360`, with `0` = directly "up" (away from the anchor in the 12-o'clock direction) and increasing clockwise — same convention the original radial spec used.
- **`offset.zIndex`** is also chain-relative: `0` means "same stacking layer as whatever this is anchored to"; a positive or negative integer shifts that many layers above/below. A slot's fully resolved z, relative to main (whose baseline is `0`), must never resolve to exactly `0` — that value is reserved to mean "the same layer as main."

### Placement formula

```
mainRadius = mainBounds.width / 2                                    // live; reflects main_window_scale
subSize    = computeWindowSize(variant, { scale: subagent_window_scale })  // independent of main_window_scale
subRadius  = subSize.width / 2

touchingDistance(relativeTo) = (relativeTo === -1 ? mainRadius : subRadius) + subRadius
radius_px  = touchingDistance(relativeTo) + (offset.stepCount - 1) * (2 * subRadius)

refCenter  = (relativeTo === -1) ? mainCenter : resolve(relativeTo).center

center.x   = refCenter.x + radius_px * sin(toRadians(offset.angleDeg))
center.y   = refCenter.y - radius_px * cos(toRadians(offset.angleDeg))

topLeft.x  = center.x - subSize.width / 2
topLeft.y  = center.y - subSize.height / 2
```

Note `main_window_scale` and `subagent_window_scale` never appear as explicit multiplicative terms against each other anywhere in this formula — each enters exactly once, through its own independent channel (`mainBounds`, already reflecting `main_window_scale`; `subSize`, computed solely from `subagent_window_scale`), and the two combine by **addition** (`touchingDistance`), not multiplication. That's what makes this stable under independent scaling: there's no "scale of a scale."

### Resolution algorithm

Slots resolve via **memoized recursion**, not array order (array order is fill order, not dependency order, and a slot may depend on one that appears later in the array):

```
resolve(i):
  if i == -1: return { center: mainCenter, z: 0 }
  if resolved[i] exists: return resolved[i]
  if i is currently being resolved: raise CycleError
  mark i as currently-resolving
  parent = resolve(slots[i].relativeTo)
  result = { center: computeCenter(parent.center, slots[i].offset),
             z: parent.z + slots[i].offset.zIndex }
  resolved[i] = result
  clear "currently-resolving" mark for i
  return result
```

### Validation

A layout file is valid iff **all** of:

1. `slots` is a non-empty array.
2. Every `slots[i].relativeTo` is an integer in `[-1, slots.length - 1]` and is not equal to `i` (no self-reference).
3. Every `offset.stepCount > 0`.
4. At least one slot has `relativeTo === -1`.
5. Every slot's `relativeTo` chain reaches `-1` in a finite number of hops with no repeated node (no cycles, no component disconnected from main) — checked by graph traversal, independent of array order.
6. Every slot's fully-resolved `z` (relative to main) is `≠ 0`.

An invalid file is rejected at load time with an error identifying which rule failed, the same posture `lib/ceap-manifest.js`'s `validateManifest` already takes for pack manifests.

### Storage and sharing

Mirrors the existing pet-pack convention exactly:

- **Bundled**: `renderer/subagent-layouts/<name>.json` — ships `radial.json`, `linear-left.json`, `linear-right.json`, `linear-top.json`, `linear-bottom.json`. A `square.json` (radial's compass angles, with diagonal slots pulled out via the same corner math as the linear files) is a natural candidate but left to the builder to decide whether it ships in the first pass.
- **Custom/user-authored**: `~/.openpeon/subagent-layouts/<name>.json`, parallel to `~/.openpeon/pets/<name>/` — created by copying a bundled file (or starting blank) and hand-editing it, exactly how a custom pet pack is made today. No in-app write path, no auto-generated working copy.
- **Active selection**: config stores just the layout's `name` (`subAgentLayout: "<name>"`), same pattern as `pet: "<name>"`.

### CLI

Mirrors `packs list`/`packs use` (`lib/cli/packs.js`) exactly — no `save`, since there's nothing in-app that mutates a layout file:

- `peon-pet subagent-layout list` — bundled + custom names, `*` marks the active one.
- `peon-pet subagent-layout use <name>`.
- `peon-pet subagent-scale [value]` — get/set `subagent_window_scale` (default `0.5`), a separate command from the existing `scale` (`main_window_scale`), since the two are intentionally independent.

### Z-ordering mechanism (resolved during builder check)

Electron's `BrowserWindow` has `moveAbove(id)` (position directly above another specific window) and `setAlwaysOnTop(flag, level, relativeLevel)` (the third argument is a numeric relative level) — both support genuine relative ordering among an arbitrary number of windows, not just a front/back boolean. So an arbitrary-integer `zIndex`, as specified, is realizable: resolve every slot's `z`, sort all windows (main plus every visible sub-agent) by that resolved value, and call `moveAbove` in ascending order. No scope-down needed; this was a real risk worth checking, not a reason to simplify the goal.

### `subAgentMargin` (resolved during builder check)

`subAgentMargin` (an existing `lib/config-manager.js` field, default `12`) has no place in this design — removing fixed-pixel margins in favor of purely proportional, live-derived distances was the explicit motivating decision for this whole redesign (see "Approaches considered," item 3's rejection). It's dead config once this ships; a cleanup task should remove it rather than fold it into `touchingDistance`.

### Sub-agent window cap: `slots.length`, further bounded by `subAgentLimit`

The existing hardcoded `MAX_SUB_AGENT_WINDOWS = 5` constant in `main.js` predates this design and is superseded by it — but not simply by `slots.length` alone. There are now two independent caps:

- **`slots.length`** — the active layout's own natural slot count, as established above.
- **`subAgentLimit`** — a new, separate, user-configurable config field (default: unlimited — no artificial restriction beyond `slots.length`), set via `peon-pet subagent-limit [value]` (same get-if-no-arg/set-if-arg pattern as every other setting in `lib/cli/settings.js`). Lets a user who likes a layout's shape but wants fewer visible sub-agents (less screen clutter) cap it below the layout's own slot count, independent of which layout is active.

The engine's effective cap is `Math.min(slots.length, subAgentLimit ?? Infinity)`. **`subAgentLimit: 0` is a short circuit that disables sub-agent windows entirely**, regardless of layout. Mechanically this falls out of the existing rank/reconcile functions without new branching — `rankSubagents(entries, 0)` already returns `[]`, and `reconcileSubagentWindows(currentlyWindowed, [])` already produces "destroy everything, create nothing" — but it's worth an explicit fast path in the roster-tracking code too (skip subscribing to `jsonl-watcher`'s subagent events at all when the limit is `0`), rather than relying solely on the emergent zero-length-array behavior, since there's no reason to track activity for windows that can never appear.

### Why a circle is stable and a square only *mostly* is

Worth stating plainly, since it was the crux of a long back-and-forth: a **pure radial layout is exact under any scale combination**, independent or not — every slot shares the identical `stepCount: 1` relative to main, so there's no relationship *between slots* to drift. A **linear or square layout's corner math is exact by construction too**, but only because it no longer bakes a ratio into a frozen number — each corner is live-anchored to its neighbor (`relativeTo` pointing at another slot, not main), so the perpendicular relationship is re-derived from the current `subRadius` every render, not approximated from a reference case. Both are now exact; the earlier "accepted drift" conversation was specifically about the *previous*, rejected design.

## Relationship to the ranking/reconciliation design (unaffected, still applies)

The superseded plans' tracked-roster and ranking work is **not** invalidated by this doc:

- The `knownSubagents` map, `rankSubagents`/`reconcileSubagentWindows` promote/demote model, and the `jsonl-watcher.js` foreground despawn-false-positive fix are all independent of *how* positions are computed, and still apply as designed.
- `maxSlotsForLayout(layout)` is replaced by `Math.min(slots.length, subAgentLimit ?? Infinity)` (see "Sub-agent window cap" above) — simpler than a function that would otherwise need to know about every layout by name, while still allowing a user-set ceiling independent of whichever layout is active.
- Array index continuing to mean "rank order" (which real sub-agent fills which slot) is unchanged; only the geometric meaning of a slot's *content* changed.

## What's left to the builder

- The actual authored numbers for `linear-left/right/top/bottom`'s corner slots (the trig in this doc, worked out once per file against a reference pack/scale).
- Whether `square.json` ships in the first pass or is deferred.
- Exact CLI error messages/flag parsing, following `lib/cli/settings.js`/`lib/cli/packs.js`'s existing conventions.
- File-loading/parsing module structure — likely mirrors `lib/ceap-manifest.js`'s `loadManifestFromDir` pattern, including the validation rules above.
- Whether the four `linear-*` files are hand-authored once or generated by a small one-off authoring script (discussed and left open — either is consistent with this design, since the script, if built, only runs at authoring time, never at runtime).
