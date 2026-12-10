# Session Timing Config, Dock Menu Overhaul, and Managed DevTools Window

**Date:** 2026-12-10

**Status:** Design — approved in conversation, writing plan next

## Intent and why

Three related requests surfaced together: (1) the hot/warm/cold session-tracker
thresholds are hardcoded and should be tunable through the existing CLI/config
pattern; (2) the dock's right-click menu needs a "show dev console" entry,
since DevTools today only auto-opens under `--dev`. Investigating (2) surfaced
real duplication already in the dock menu (two Quit items, a Hide/Show Pet item
that duplicates native macOS Hide) and one piece of app logic (`petVisible`)
that would regress if that item were deleted without replacement. Working
through the fix generalized into one mechanism — a WindowManager-level "don't
show windows while the app is natively hidden" gate — which then made it
natural to bring DevTools itself fully under WindowManager management instead
of treating it as a Chromium-internal special case, unifying `--dev` mode and
the dock-menu toggle onto one code path.

## Goals

- `hotSeconds`/`warmSeconds`/`coldSeconds` configurable via CLI, defaulting to
  today's hardcoded values, each an independent phase duration (not a
  cumulative cutoff), live-reloadable without restart.
- Dock menu: no duplicate Quit, a working Snap-to-Corner that greys out the
  corner the window is already at, and a Show/Hide Dev Console toggle that
  stays in sync even when DevTools is closed via its own window chrome.
- DevTools becomes a WindowManager-tracked window, used by both `--dev`
  auto-open and the dock-menu toggle.
- Every WindowManager-tracked window (main, sub-agent, tooltip, devtools)
  automatically defers showing itself while the app is natively hidden
  (Cmd+H / Dock "Hide"), with no per-window-type special casing.

## Non-goals

- Windows/Linux dock-menu parity (no Tray icon exists; explicitly deferred
  until those platforms have dev machines).
- Changing `buildSessionStates`'s hot/warm/cold *selection* logic
  (`lib/session-tracker.js`) — only how `main.js` computes the cutoffs it
  passes in changes.
- Any UI for editing these settings beyond the CLI (no in-app settings panel).
- Reworking `WindowManager`'s generic `hide-all`/`show-all` event support,
  which becomes unused by production code but stays as tested, reusable
  infrastructure.

## Anti-goals

- A dock-menu item that silently stops reflecting reality (e.g. still says
  "Hide Dev Console" after the user closed DevTools via its own window's
  close button).
- Reintroducing the `petVisible`-staleness bug class (a hand-rolled flag
  drifting from what the OS actually did) anywhere else in this change.
- A sub-agent or tooltip window popping unexpectedly on screen while the user
  has deliberately hidden the whole app.

## Constraints

- Reuses the existing `lib/config-manager.js` + `lib/cli/settings.js` get/set
  CLI pattern exactly (one command per setting, no-arg reads, arg
  validates+writes).
- Dock menu stays `darwin`-gated; no Tray fallback added now.
- `app.isHidden()` is macOS-only — every call site using it must
  platform-guard.
- `contents.setDevToolsWebContents()` requires a `webContents` that has never
  navigated, and the caller must destroy the `devToolsWebContents` window
  itself when DevTools closes — Electron does not do this automatically once
  a custom target is supplied.

## Approaches considered

### Session timing

1. **Lift the three existing constants into config unchanged** (same
   cumulative-cutoff semantics). Rejected after re-reading
   `buildSessionStates`: `WARM_MS` is used as a cumulative age cutoff, not a
   duration, so this would keep a mismatch between the config's apparent
   meaning ("warm lasts 120s") and its actual effect (warm would really last
   `120 - hotSeconds` seconds).
2. **Three independent phase durations, combined into cumulative cutoffs in
   `main.js` before calling `buildSessionStates`/`tracker.prune`.** Adopted —
   `session-tracker.js` stays untouched; `main.js` computes `hotCutoff`,
   `warmCutoff = hotCutoff + warmSeconds*1000`,
   `pruneCutoff = warmCutoff + coldSeconds*1000` and passes those through.

### Dock menu Hide/Show Pet vs. native Hide

1. **Keep the custom item as-is.** Rejected — genuinely redundant with native
   "Hide"/"Show All Windows" for the visible effect.
2. **Delete the item outright.** Rejected — `main.js:451`'s
   `if (!petVisible) wm.updateState(sessionId, { visible: false })` depends
   on the flag that item's click handler was the sole writer of; deleting
   both without replacement silently breaks "new sub-agent windows shouldn't
   pop up visible while the pet is hidden."
3. **Delete the item, replace the one read site with `app.isHidden()`.**
   Adopted, then superseded by the WindowManager-wide gate below, which
   replaces this one-off check with a general mechanism.

### App-hidden visibility gate

1. **Ad hoc `app.isHidden()` checks at each window-creation call site**
   (sub-agent spawn, tooltip show, devtools open). Rejected as the final
   shape — works, but scatters the same check across every current and
   future window type.
2. **One gate inside `WindowManager._applyVisibility`, with `_reconcile`
   delegating to it instead of duplicating the show/hide branch.** Adopted —
   covers registration-time and update-time showing for every tracked window
   in one place.

### DevTools window

1. **Leave DevTools as Chromium's internal detached view; gate its one open
   call site with the same `app.isHidden()` check used elsewhere.** Workable,
   but keeps DevTools as a special case outside WindowManager, needing its
   own duplicate gate logic and its own separate dock-menu-sync listeners.
2. **Render DevTools into our own `BrowserWindow` via
   `contents.setDevToolsWebContents()`, and register that window with
   WindowManager like any other.** Adopted — DevTools gets the app-hidden
   gate for free from the same mechanism as every other window, and `--dev`
   mode's auto-open becomes the same function call as the dock-menu toggle,
   removing the separate code path entirely.

## The design, as decided

### 1. Session timing (`lib/config-manager.js`, `lib/cli/settings.js`, `main.js`)

`getAppConfig()` gains three fields, each a phase duration in seconds:

```js
hotSeconds:  raw.hotSeconds  ?? 30,
warmSeconds: raw.warmSeconds ?? 120,
coldSeconds: raw.coldSeconds ?? 120,
```

`lib/cli/settings.js` gains three commands, same shape as
`subagent-limit`/`corner-radius`:

```js
program.command('hot-seconds [value]')...   // Number.isInteger(n) && n > 0
program.command('warm-seconds [value]')...
program.command('cold-seconds [value]')...
```

`main.js`'s current module-level `const HOT_MS`/`WARM_MS`/`COLD_MS`/
`SESSION_PRUNE_MS` (lines 316-319) become values resolved from config,
recomputed in `applyConfigHotReload()` alongside `scale`/`borderEnabled`
(same hot-reload mechanism, no restart needed):

```js
let hotMs, warmMs, pruneMs;
function resolveSessionTiming(cfg) {
  const hotSeconds  = cfg.hotSeconds  ?? 30;
  const warmSeconds = cfg.warmSeconds ?? 120;
  const coldSeconds = cfg.coldSeconds ?? 120;
  hotMs  = hotSeconds * 1000;
  warmMs = hotMs + warmSeconds * 1000;
  pruneMs = warmMs + coldSeconds * 1000;
}
```

Called once at startup and again inside `applyConfigHotReload()`. The two
call sites (`sendSessionUpdate`'s
`buildSessionStates(tracker.entries(), now, HOT_MS, WARM_MS, 10)` and the
prune call `tracker.prune(now - SESSION_PRUNE_MS)`) switch to reading
`hotMs`/`warmMs`/`pruneMs`. `lib/session-tracker.js` is unchanged — it
already treats its two threshold arguments as cumulative cutoffs, which is
exactly what `main.js` now computes.

### 2. Dock menu (`main.js`)

`buildDockMenu` becomes a pure function of an explicit state object; nothing
it reads comes from a closure over mutable module state:

```js
function buildDockMenu({ devToolsOpen, activeCorner }) {
  return Menu.buildFromTemplate([
    { label: 'Snap to Corner', submenu: [
        { label: 'Bottom Left',  enabled: activeCorner !== 'bottom-left',  click() { snapToCorner('bottom-left');  refreshDockMenu(); } },
        { label: 'Bottom Right', enabled: activeCorner !== 'bottom-right', click() { snapToCorner('bottom-right'); refreshDockMenu(); } },
        { label: 'Top Left',     enabled: activeCorner !== 'top-left',     click() { snapToCorner('top-left');     refreshDockMenu(); } },
        { label: 'Top Right',    enabled: activeCorner !== 'top-right',    click() { snapToCorner('top-right');    refreshDockMenu(); } },
      ] },
    { type: 'separator' },
    { label: devToolsOpen ? 'Hide Dev Console' : 'Show Dev Console', click() { toggleDevConsole(); } },
  ]);
}
```

No "Show/Hide Pet" item (native Hide/Show All Windows covers it) and no
custom "Quit" item (native Dock "Quit" covers it) — both removed from the
template, along with their associated dead code (`let petVisible = true;`
and its one other read site), per the "Approaches considered" resolution
above.

State detection:

```js
function getActiveCorner() {
  if (!win || win.isDestroyed()) return null;
  const [w, h] = win.getSize();
  const [curX, curY] = win.getPosition();
  const display = screen.getDisplayNearestPoint({ x: curX, y: curY });
  for (const corner of ['bottom-left', 'bottom-right', 'top-left', 'top-right']) {
    const { x, y } = cornerPosition(corner, display.workArea.width, display.workArea.height, w, h);
    if (display.workArea.x + x === curX && display.workArea.y + y === curY) return corner;
  }
  return null;
}

function currentDockMenuState() {
  return {
    devToolsOpen: !!(win && !win.isDestroyed() && win.webContents.isDevToolsOpened()),
    activeCorner: getActiveCorner(),
  };
}

function refreshDockMenu() {
  if (process.platform === 'darwin') app.dock.setMenu(buildDockMenu(currentDockMenuState()));
}
```

All three existing `app.dock.setMenu(buildDockMenu())` call sites (initial
setup, `applyConfigHotReload()`, the old click handlers) become
`refreshDockMenu()`. `snapToCorner()`'s four click handlers call
`refreshDockMenu()` after snapping (they don't today). `wm.on('drag-ended',
...)` (`main.js:63`, already fires once a manual drag finishes and the
position is saved) also calls `refreshDockMenu()`, so a plain mouse drag
updates the corner grey-out too, not just a menu-driven snap.
`win.webContents.on('devtools-opened'/'devtools-closed', refreshDockMenu)`
keeps the Dev Console label correct when DevTools is closed via its own
window's close button rather than the menu.

### 3. App-hidden visibility gate (`lib/window-manager.js`)

```js
constructor({ screen, isAppHidden } = {}) {
  // ...
  this._isAppHidden = isAppHidden || (() => process.platform === 'darwin' && require('electron').app.isHidden());
}

_applyVisibility(entry, visible) {
  const { win, state } = entry;
  if (win.isDestroyed()) return;
  if (visible && this._isAppHidden()) {
    state.visible = false;  // suppressed; the next legitimate visible:true retries once unhidden
    return;
  }
  if (visible) { state.showInactive ? win.showInactive() : win.show(); }
  else { win.hide(); }
  state.visible = visible;
}

_reconcile(entry) {
  const { win, state } = entry;
  if (win.isDestroyed()) return;
  this._applyVisibility(entry, state.visible);
  win.setIgnoreMouseEvents(state.ignoreMouseEvents);
}
```

`_reconcile` (used by `register()`, i.e. every new sub-agent/tooltip/devtools
window) delegating to `_applyVisibility` instead of duplicating its show/hide
branch means the gate covers window creation and later updates identically,
with no per-window-type code. Suppressing via `state.visible = false`
(rather than leaving it `true`) matters: it ensures the next ordinary
`updateState(key, { visible: true })` call — which will happen anyway as
part of normal reconciliation once the app is active again — actually
re-triggers `_applyVisibility` instead of being skipped as a no-op change.

`main.js:451`'s ad hoc check is deleted; the behavior is now automatic.

### 4. DevTools as a managed window (`lib/window-manager.js`, `main.js`)

```js
// lib/window-manager.js
function createDevToolsWindowState() {
  return {
    visible: true, autoShow: true, showInactive: false,
    ignoreMouseEvents: false, isDraggable: false, trackHover: false,
    x: 0, y: 0, width: 900, height: 600,
    group: null, lastActivity: 0, activity: 'active',
    linkedTo: null, zOrder: 1,
    _dragOffsetX: 0, _dragOffsetY: 0,
  };
}
```

```js
// main.js
let devtoolsWin = null;

function openDevToolsWindow() {
  devtoolsWin = new BrowserWindow({ width: 900, height: 600, title: 'DevTools' });
  win.webContents.setDevToolsWebContents(devtoolsWin.webContents);
  win.webContents.openDevTools({ mode: 'detach' });
  wm.register('devtools', devtoolsWin, createDevToolsWindowState());
}

function toggleDevConsole() {
  if (!win || win.isDestroyed()) return;
  if (win.webContents.isDevToolsOpened()) win.webContents.closeDevTools();
  else openDevToolsWindow();
}

win.webContents.on('devtools-closed', () => {
  wm.unregister('devtools');
  if (devtoolsWin && !devtoolsWin.isDestroyed()) devtoolsWin.destroy();
  devtoolsWin = null;
  refreshDockMenu();
});
win.webContents.on('devtools-opened', refreshDockMenu);
```

`main.js:972-974`'s `if (IS_DEV) { win.webContents.openDevTools({ mode:
'detach' }); }` becomes `if (IS_DEV) openDevToolsWindow();` — the only
caller-visible change for dev mode is that its DevTools window is now the
same tracked window the dock menu toggle creates, so it participates in the
app-hidden gate, gets destroyed/recreated correctly across open/close
cycles, and keeps the dock-menu label in sync — none of which `--dev` mode
had before.

## What's left to the builder

- Exact placement of the new `hot-seconds`/`warm-seconds`/`cold-seconds`
  commands within `lib/cli/settings.js` (ordering among existing commands is
  cosmetic).
- Whether `devtoolsWin`'s initial size/position should be remembered across
  sessions (e.g. via `cfgMgr`) — not requested; default to a fixed size each
  open unless trivial to add.
- Test coverage: `lib/window-manager.js` already has a test suite
  (`tests/window-manager.test.js`) covering `_applyVisibility`/`_reconcile`/
  `autoShow` — the new `isAppHidden` injection point should get equivalent
  tests there (inject a stub predicate, same DI pattern already used for
  `screen`).
- Confirming `BrowserWindow` constructor options for the devtools window
  (resizable, minimizable, etc.) beyond the width/height/title shown above —
  defaults are probably fine.
