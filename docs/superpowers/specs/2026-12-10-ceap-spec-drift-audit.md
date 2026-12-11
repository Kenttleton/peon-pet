# CEAP Spec Drift Audit

**Status:** TODO — backlog, not started. Larger than a single task; needs its own brainstorm/plan when picked up. Filed so the gap doesn't get rediscovered as a mystery inconsistency later.

**Date:** 2026-12-10

## Problem

`docs/ceap-spec.md` is marked `Status: Completed — v1.0 implemented`, but a lot of real, shipped behavior has been built since that status was set — session hot/warm/cold tracking (most recently reworked into sequential, independently-configurable per-phase timers), the sub-agent window system (spawning, ranking, layouts), the dock menu, DevTools-as-a-managed-window, agent-agnostic activity detection. CEAP only documents the pack-manifest contract and the six animation categories; it was never updated as those adjacent systems evolved, even though at least two of them render using CEAP's own pack assets and belong in its scope.

Two concrete, already-known gaps surfaced while touching the "Event Mapping" section during the agent-agnostic activity-detection work:

1. **Session dots.** CEAP's `dot_colors` section (manifest field, colors only) names its three keys `hot`/`warm`/`off` — but the actual session-tracker code now calls the three phases `hot`/`warm`/`cold`, and nothing in CEAP describes the phase *timing* at all (durations, the fact that each phase is now independently configurable via `hot-seconds`/`warm-seconds`/`cold-seconds`, or the sequential-timer semantics — each phase's own duration, no cumulative math, isolation from a live config change to a different phase). A pack author reading CEAP today has no way to know the dot behavior is configurable or how it actually progresses.
2. **Sub-agent windows.** CEAP never mentions that a pack's own `categories`/sprite assets are reused for sub-agent windows (scaled via `subAgentWindowScale`, independent of the main pet's own scale) — a pack author has no way to learn from CEAP that their animations will render in two different contexts (the main pet, and every concurrent sub-agent), or that sub-agent windows have their own activity/roster tracking distinct from session dots.

## Goal

A documentation-accuracy pass, not a new feature: read through what's actually implemented today across the systems above, and bring CEAP back into sync — updating existing sections (like `dot_colors`) and adding whatever sections are missing (sub-agent window rendering), so CEAP is once again a trustworthy description of current behavior for a pack author or anyone else reading it cold.

## Sketch (not a committed design — revisit when picked up)

- Resolve the `off`/`cold` naming mismatch — likely rename the manifest key to match the internal phase name, or explicitly document why they differ, whichever turns out right once looked at properly (this alone might be a user-facing config/manifest change, not just docs — worth confirming before assuming it's docs-only).
- Add a "Session Timing" section (or extend `dot_colors`) describing the three phases, their configurability, and the sequential/isolated semantics — could largely reuse language from `docs/superpowers/specs/2026-12-10-sequential-phase-timers-design.md`.
- Add a "Sub-Agent Rendering" section describing that sub-agent windows are additional instances of the active pack's categories, their own scale factor, and their own activity tracking (distinct from the main session dots) — cross-reference whatever's authoritative for sub-agent layout/positioning today (`docs/superpowers/specs/2026-12-07-subagent-layout-polar-chain-design.md` and its superseding plans).
- Beyond these two named gaps, do a fuller pass: check whether the dock menu, DevTools, or agent-agnostic activity detection introduced anything else that's actually part of CEAP's pack-author-facing contract (most of those are app-level UI, not pack format, and likely out of scope — but confirm rather than assume).
- Decide whether any of this rises to a CEAP version bump (a schema change pack authors need to know about) versus being purely descriptive of already-existing behavior — CEAP's own "Future Work" section's convention is to defer undesigned schema changes to their own brainstorm rather than bundle them into a docs pass.

## Non-goals

- Changing CEAP's actual six animation categories or its core manifest schema as part of this pass, unless the audit turns up a real missing manifest-level capability (e.g. a sub-agent-specific sprite override) — that would be new-feature work needing its own brainstorm, not folded into a drift-correction pass.
- Auditing systems that are clearly outside CEAP's scope (dock menu UI, DevTools window management) just because they were also built recently — CEAP is the pack-author contract, not a changelog of everything peon-pet does.
