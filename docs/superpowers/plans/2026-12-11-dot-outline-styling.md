# Dot Outline Styling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a pack's `dot_colors.<state>` value be an object with its own optional outline (color + width), so session dots stay visible against any desktop background and artists can style the ring to match their pet — including a fill-transparent, outline-only look for the cold/off state.

**Architecture:** `dot_colors.<hot|warm|off>` accepts either the existing bare CSS-color string (unchanged meaning) or `{ color, outline?: { color, width? } }`. Validation in `lib/ceap-manifest.js` accepts both shapes; `lib/ceap-manifest.js#resolvePack` keeps forwarding `dot_colors` unchanged (no shape-specific logic there). The renderer normalizes both shapes into `{ color, outline: {color, width} | null }` via a new pure `normalizeDotStateColor()` in `renderer/player.mjs`, and `renderer/app.mjs#redrawDots()` draws the existing `PIXI.Graphics` circle's `.fill()` as today, then an additional `.stroke()` when `outline` is present — scaled by the same `currentWinWidth / 200` factor already used for `dotRadius`, with `alignment: 0` so the stroke sits entirely outside the fill and never shrinks the pack's chosen dot color.

**Tech Stack:** PixiJS 8.21.0 (`Graphics.circle().fill().stroke()`), Jest (`node --experimental-vm-modules`), Node `lib/ceap-manifest.js` manifest validation.

**Spec:** this plan's design was agreed in conversation (no separate spec file — small change); the agreed shape is reproduced in Global Constraints below.

## Global Constraints

- `dot_colors` keeps exactly three keys: `hot`, `warm`, `off`. No new top-level keys.
- A bare CSS-color string remains valid for any key — 100% backward compatible, no existing pack needs migration.
- The object form is `{ color: <CSS string, required>, outline?: { color: <CSS string, required>, width?: <number> } }`.
- `outline.width` defaults to `1.5` when `outline` is present but `width` is omitted (exact value from the conversation).
- One outline style per dot state (not shared globally across states) — a pack that wants the same ring everywhere repeats the same `outline` object under each key it wants it on.
- The outline scales with the pet via the existing `currentWinWidth / 200` factor (same one `dotRadius` already uses in `renderer/app.mjs:196`) — no separate scaling config.
- No cross-pack fallback for `dot_colors` (already true today — preserved, not touched).
- `docs/ceap-spec.md`'s `dot_colors` section documents both shapes.

## Review Focus

- A pack sets `outline` but omits `color` on the same state object — must still be rejected (`color` is required whenever the object form is used, outline or not).
- `outline.width` of `0` or a negative number — must be rejected; a renderer silently drawing a zero/negative-width stroke is a worse failure than refusing to load the pack.
- Every existing pack's plain-string `dot_colors` values (`orc`, `orc-tavern`, `hello-kitty`, `test-atlas`, `laptop-guy`, and capybara's own `hot`/`warm`) must keep rendering exactly as before — `normalizeDotStateColor` must treat a bare string as `{ color: thatString, outline: null }` with nothing added.
- The capybara "cold, ring-only" case: `off: { color: "rgba(0,0,0,0)", outline: {...} }` must still draw the stroke even though the fill is fully transparent — the two PIXI calls are independent, but this is the one case the whole feature exists for, so it must be explicitly checked, not assumed.
- `renderer/player.mjs#buildTooltipHtml` is called from `renderer/app.mjs#handlePointerMove` with the module-level `dotColors` object, which changes shape from `{hot: string, ...}` to `{hot: {color, outline}, ...}` — the call site must be updated to pass `.color` through, or the hover tooltip's color swatch silently renders `[object Object]` instead of a color.

---

### Task 1: Accept the nested outline shape in manifest validation

**Files:**
- Modify: `lib/ceap-manifest.js:254-267` (the `dot_colors` block inside `validateManifest`)
- Test: `tests/ceap-manifest.test.js`

**Interfaces:**
- Consumes: nothing new — uses the existing `isPlainObject(v)` helper already in `lib/ceap-manifest.js:16-18`.
- Produces: `validateManifest(manifest)` (unchanged signature, `string[]` of errors) now also accepts `dot_colors.<key>` as `{ color: string, outline?: { color: string, width?: number } }`, in addition to the existing bare-string form. `resolvePack`'s `dotColors` output (`lib/ceap-manifest.js:384-388`) needs no change — it already forwards `manifest.dot_colors` by shallow spread, which passes nested object values through unchanged.

- [ ] **Step 1: Write the failing tests** in `tests/ceap-manifest.test.js`, in the existing `dot_colors` describe block (near line 284-310):

```js
test('accepts dot_colors object value with color and no outline', () => {
  const m = validManifest({ dot_colors: { off: { color: 'rgba(0,0,0,0)' } } });
  expect(validateManifest(m).some(e => e.includes('dot_colors'))).toBe(false);
});

test('accepts dot_colors object value with an outline including width', () => {
  const m = validManifest({ dot_colors: { off: { color: 'rgba(0,0,0,0)', outline: { color: 'rgba(140,132,120,0.9)', width: 2 } } } });
  expect(validateManifest(m).some(e => e.includes('dot_colors'))).toBe(false);
});

test('accepts dot_colors object value with an outline omitting width', () => {
  const m = validManifest({ dot_colors: { off: { color: 'rgba(0,0,0,0)', outline: { color: 'rgba(140,132,120,0.9)' } } } });
  expect(validateManifest(m).some(e => e.includes('dot_colors'))).toBe(false);
});

test('rejects dot_colors object value missing color', () => {
  const m = validManifest({ dot_colors: { hot: { outline: { color: '#000' } } } });
  expect(validateManifest(m).some(e => e.includes('dot_colors.hot.color'))).toBe(true);
});

test('rejects dot_colors object value with non-string color', () => {
  const m = validManifest({ dot_colors: { hot: { color: 5 } } });
  expect(validateManifest(m).some(e => e.includes('dot_colors.hot.color'))).toBe(true);
});

test('rejects dot_colors outline that is not an object', () => {
  const m = validManifest({ dot_colors: { hot: { color: '#fff', outline: 'gray' } } });
  expect(validateManifest(m).some(e => e.includes('dot_colors.hot.outline'))).toBe(true);
});

test('rejects dot_colors outline with non-string color', () => {
  const m = validManifest({ dot_colors: { hot: { color: '#fff', outline: { color: 5 } } } });
  expect(validateManifest(m).some(e => e.includes('dot_colors.hot.outline.color'))).toBe(true);
});

test.each([0, -1])('rejects dot_colors outline with non-positive width (%d)', (width) => {
  const m = validManifest({ dot_colors: { hot: { color: '#fff', outline: { color: '#000', width } } } });
  expect(validateManifest(m).some(e => e.includes('dot_colors.hot.outline.width'))).toBe(true);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- ceap-manifest`
Expected: the 8 new tests FAIL (current code rejects any non-string `dot_colors.<key>` value outright); all pre-existing tests in the file still PASS.

- [ ] **Step 3: Implement the validation**

Add a helper above `validateManifest` (or wherever its sibling validators like `validateAssetEntry` live) and call it from the existing `dot_colors` loop:

```js
function validateDotColorValue(key, value, errors) {
  if (typeof value === 'string') {
    if (value.length === 0) errors.push(`dot_colors.${key} must be a non-empty string (any valid CSS color) or an object with a "color"`);
    return;
  }
  if (!isPlainObject(value)) {
    errors.push(`dot_colors.${key} must be a non-empty string (any valid CSS color) or an object with a "color"`);
    return;
  }
  if (typeof value.color !== 'string' || value.color.length === 0) {
    errors.push(`dot_colors.${key}.color must be a non-empty string (any valid CSS color)`);
  }
  if (value.outline !== undefined) {
    if (!isPlainObject(value.outline)) {
      errors.push(`dot_colors.${key}.outline must be an object`);
    } else {
      if (typeof value.outline.color !== 'string' || value.outline.color.length === 0) {
        errors.push(`dot_colors.${key}.outline.color must be a non-empty string (any valid CSS color)`);
      }
      if (value.outline.width !== undefined && !(typeof value.outline.width === 'number' && value.outline.width > 0)) {
        errors.push(`dot_colors.${key}.outline.width must be a positive number`);
      }
    }
  }
}
```

Replace the existing `dot_colors` loop body (`lib/ceap-manifest.js:259-264`) so the `else` branch calls `validateDotColorValue(key, value, errors)` instead of the inline `typeof value !== 'string'` check.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- ceap-manifest`
Expected: all tests in `tests/ceap-manifest.test.js` PASS, including the pre-existing `rejects dot_colors values that are not strings` test (a bare number still fails both the string check and `isPlainObject`, so it still produces a `dot_colors.hot` error).

- [ ] **Step 5: Add one `resolvePack` passthrough test** confirming the object shape survives unchanged (near the existing `dotColors is forwarded...` tests, line ~516-520):

```js
test('dotColors forwards object-shaped values (including outline) from active manifest unchanged', () => {
  const dotColorsIn = { off: { color: 'rgba(0,0,0,0)', outline: { color: 'rgba(140,132,120,0.9)', width: 2 } } };
  const active = makeActive({ dot_colors: dotColorsIn });
  const { dotColors } = resolvePack(active, activeDir, makeDefault(), defaultDir);
  expect(dotColors).toEqual(dotColorsIn);
});
```

Run: `npm test -- ceap-manifest`
Expected: PASS (this exercises existing code — `resolvePack` already does `{ ...activeManifest.dot_colors }`, a shallow spread that passes nested object values through by reference).

- [ ] **Step 6: Commit**

```bash
git add lib/ceap-manifest.js tests/ceap-manifest.test.js
git commit -m "feat: accept optional per-state outline in dot_colors manifest validation"
```

---

### Task 2: Pure normalization helper in the renderer

**Files:**
- Modify: `renderer/player.mjs` (new export, placed next to `computeDotLayout`/`hitTestDot`, ~line 466)
- Test: `tests/player.test.mjs`

**Interfaces:**
- Consumes: nothing new.
- Produces: `normalizeDotStateColor(value: string | {color: string, outline?: {color: string, width?: number}}) -> {color: string, outline: {color: string, width: number} | null}`. Task 3's `renderer/app.mjs` is the only consumer.

- [ ] **Step 1: Write the failing tests** in `tests/player.test.mjs`, new `describe('normalizeDotStateColor', ...)` block near the existing `describe('computeDotLayout', ...)` (line ~605), importing `normalizeDotStateColor` alongside the other named imports at the top of the file:

```js
describe('normalizeDotStateColor', () => {
  test('a bare string becomes { color, outline: null }', () => {
    expect(normalizeDotStateColor('rgba(68,255,68,1.0)')).toEqual({ color: 'rgba(68,255,68,1.0)', outline: null });
  });

  test('an object with only color becomes { color, outline: null }', () => {
    expect(normalizeDotStateColor({ color: '#333333' })).toEqual({ color: '#333333', outline: null });
  });

  test('an object with an outline missing width defaults width to 1.5', () => {
    expect(normalizeDotStateColor({ color: 'rgba(0,0,0,0)', outline: { color: 'rgba(140,132,120,0.9)' } }))
      .toEqual({ color: 'rgba(0,0,0,0)', outline: { color: 'rgba(140,132,120,0.9)', width: 1.5 } });
  });

  test('an object with an outline specifying width keeps that width', () => {
    expect(normalizeDotStateColor({ color: '#fff', outline: { color: '#000', width: 3 } }))
      .toEqual({ color: '#fff', outline: { color: '#000', width: 3 } });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- player.test.mjs -t normalizeDotStateColor`
Expected: FAIL with "normalizeDotStateColor is not a function" (or an import error, since it doesn't exist yet).

- [ ] **Step 3: Implement `normalizeDotStateColor` in `renderer/player.mjs`**

Place it in the "Session dots" section (near line 466), with a local `const DOT_OUTLINE_DEFAULT_WIDTH = 1.5;`. One line on the approach: a `typeof value === 'string'` check returns the shorthand form immediately; otherwise read `value.color` and, when `value.outline` is present, build `{ color: value.outline.color, width: value.outline.width ?? DOT_OUTLINE_DEFAULT_WIDTH }`, else `outline: null`. Add it to the file's `export` statements.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- player.test.mjs -t normalizeDotStateColor`
Expected: PASS, and `npm test -- player.test.mjs` (full file) still PASSES with no regressions in `computeDotLayout`/`buildTooltipHtml`/etc.

- [ ] **Step 5: Commit**

```bash
git add renderer/player.mjs tests/player.test.mjs
git commit -m "feat: add normalizeDotStateColor to resolve dot_colors string/object shapes"
```

---

### Task 3: Render the outline, document the spec, restyle capybara

**Files:**
- Modify: `renderer/app.mjs:16-23` (import), `renderer/app.mjs:57-61` (no change to `DOT_COLOR_DEFAULTS` values, just confirm they stay plain strings), `renderer/app.mjs:189-209` (`redrawDots`), `renderer/app.mjs:212-222` (`handlePointerMove`'s `buildTooltipHtml` call), `renderer/app.mjs:275-288` (`onConfig` handler)
- Modify: `docs/ceap-spec.md:155-179` (`dot_colors` section)
- Modify: `renderer/assets/capybara/openpeon.json`

**Interfaces:**
- Consumes: `normalizeDotStateColor` from Task 2 (`renderer/player.mjs`).
- Produces: nothing further downstream — this is the leaf that actually draws pixels. Not unit-testable (same reason `redrawDots` already isn't: it's a module-top-level script that calls `document.getElementById`/`PIXI.Application()` on import, consistent with the existing "Pixi display objects, not pure functions" split documented at `renderer/app.mjs:167-171`). Verified manually.

- [ ] **Step 1: Import `normalizeDotStateColor`** — add it to the existing `from './player.mjs'` import list at `renderer/app.mjs:16-23`.

- [ ] **Step 2: Normalize in the `onConfig` handler** — replace `renderer/app.mjs:283-288`:

```js
const packColors = (config.dotColors) || {};
dotColors = {
  hot: normalizeDotStateColor(packColors.hot ?? DOT_COLOR_DEFAULTS.hot),
  warm: normalizeDotStateColor(packColors.warm ?? DOT_COLOR_DEFAULTS.warm),
  off: normalizeDotStateColor(packColors.off ?? DOT_COLOR_DEFAULTS.off),
};
```

(`DOT_COLOR_DEFAULTS` at `renderer/app.mjs:57-61` stays exactly as-is — three plain strings, no outline, unchanged.)

- [ ] **Step 3: Draw the outline in `redrawDots()`** — in `renderer/app.mjs:189-209`, compute `const scaleFactor = currentWinWidth / 200;` once (reusing the existing ratio `dotRadius` already derives from), replace the color lookup and draw:

```js
const state = dot.hot ? dotColors.hot : dot.warm ? dotColors.warm : dotColors.off;
g.clear();
g.circle(0, 0, dotRadius).fill(colorToRgbaString(state.color));
if (state.outline) {
  g.stroke({ width: state.outline.width * scaleFactor, color: colorToRgbaString(state.outline.color), alignment: 0 });
}
```

`alignment: 0` draws the stroke entirely outside the fill circle (per PixiJS 8's `StrokeStyle.alignment`, default `0.5` is centered, `0` is outside) — this is the one rendering choice the spec leaves open; outside-alignment was chosen so a pack's fill color is never visually shrunk by its own outline, and is called out here as the implementer's call, not something to second-guess per-task.

- [ ] **Step 4: Fix the tooltip call site** — in `renderer/app.mjs:212-222` (`handlePointerMove`), `buildTooltipHtml` still expects plain strings (its own signature and tests are untouched — see `renderer/player.mjs:551-561`). Change the call from `buildTooltipHtml(sessions, hitIndex, dotColors)` to:

```js
const html = buildTooltipHtml(sessions, hitIndex, { hot: dotColors.hot.color, warm: dotColors.warm.color, off: dotColors.off.color });
```

- [ ] **Step 5: Update `docs/ceap-spec.md`'s `dot_colors` section** (lines 155-179) to document the object form alongside the existing string form: add a paragraph stating each key may be a bare CSS string (unchanged) or `{ color, outline?: { color, width? } }`; `outline.width` defaults to `1.5`; outline is per-key (not shared across hot/warm/off); a transparent `color` (`rgba(...,0)`) combined with an `outline` renders a ring with no visible fill, which is how a pack makes a state's dot an outline-only indicator. Include a JSON example showing exactly that (an `off` entry with `color: "rgba(0,0,0,0)"` and a stone-gray `outline`).

- [ ] **Step 6: Restyle `renderer/assets/capybara/openpeon.json`** — change its `dot_colors.off` from `"rgba(40, 40, 40, 1.0)"` to the nested form: `{ "color": "rgba(0,0,0,0)", "outline": { "color": "rgba(140,132,120,0.9)" } }` (width omitted — defaults to `1.5`). Leave `hot`/`warm` as their existing plain amber strings (no outline requested for those).

- [ ] **Step 7: Run the full automated suite**

Run: `npm test`
Expected: all tests PASS, including `tests/assets.test.js`'s `capybara/openpeon.json validates` (exercises the restyled manifest end-to-end through `validateManifest`) and `tests/player.test.mjs`'s existing `buildTooltipHtml` tests (untouched signature).

- [ ] **Step 8: Manual verification** — `npm run dev` (or reload the already-running dev instance), with the capybara pack active and a tracked session present. Confirm:
  - The `off`/cold dot shows **only a stone-gray ring, no filled center** (the motivating case — fill alpha 0, stroke still drawn).
  - `hot`/`warm` dots render exactly as before (plain amber, no ring) — confirms the backward-compatible string path is untouched.
  - Resize the pet (change scale) and confirm the ring's thickness visibly scales with the dot, not staying a fixed pixel width.
  - Hover a dot to open the tooltip; confirm the status text's color swatch still renders a real color, not `[object Object]` (Review Focus item 5).

- [ ] **Step 9: Commit**

```bash
git add renderer/app.mjs docs/ceap-spec.md renderer/assets/capybara/openpeon.json
git commit -m "feat: render optional per-state dot outlines, restyle capybara's cold dot"
```
