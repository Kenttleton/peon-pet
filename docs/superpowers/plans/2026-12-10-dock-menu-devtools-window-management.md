# Dock Menu & DevTools Window Management Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove duplicate/stale items from the macOS dock menu (duplicate Quit, a Hide/Show Pet item redundant with native Hide), add a working Snap-to-Corner grey-out and a Show/Hide Dev Console toggle, and make every on-screen window — including DevTools — automatically defer showing itself while the app is natively hidden (Cmd+H / Dock "Hide").

**Architecture:** `WindowManager` gains one injectable predicate (`isAppHidden`) checked inside the single code path that actually calls `.show()`/`.showInactive()` (`_applyVisibility`), with `_reconcile` (used by every `register()`) delegating to it instead of duplicating the show/hide branch — this covers every current and future tracked window with no per-window-type code. DevTools is converted from a Chromium-internal detached view into a plain `BrowserWindow` (via `contents.setDevToolsWebContents()`) registered with `WindowManager` like any other window, so it inherits the same gate. The dock menu becomes a pure function of an explicit state object (`devToolsOpen`, `activeCorner`), detected fresh on every rebuild rather than read from closures over mutable module state.

**Tech Stack:** Node.js, Electron (`BrowserWindow`, `Menu`, `app.dock`, `contents.setDevToolsWebContents`), Jest.

**Spec:** `docs/superpowers/specs/2026-12-10-session-timing-dock-menu-devtools-design.md` (§2-4: "Dock menu", "App-hidden visibility gate", "DevTools as a managed window")

## Global Constraints

- `app.isHidden()` is macOS-only — every call site using it (directly or via the injected default) must platform-guard with `process.platform === 'darwin'`.
- `contents.setDevToolsWebContents(webContents)` requires a `webContents` that has never navigated, and closing DevTools does **not** destroy that `webContents`/its owning `BrowserWindow` — the caller must call `.destroy()` on it explicitly.
- No Tray icon, no Windows/Linux dock-menu parity in this plan — stays `darwin`-gated, matching the existing code.
- `WindowManager`'s generic `hide-all`/`show-all` event support is not removed — it becomes unused by production code in this plan but stays as tested infrastructure (not in scope to delete).

## Review Focus

- **A sub-agent/tooltip window is created while the app is natively hidden** — it must not pop up on screen, and must become visible once the app is un-hidden and the next legitimate visibility update fires (not stay permanently stuck invisible).
- **DevTools closed via its own window's close button**, not the dock menu — the dock menu's label must still read "Show Dev Console" the next time it's opened, and the underlying `BrowserWindow`/`webContents` must actually be destroyed (not leaked).
- **Re-opening DevTools after closing it once** — `setDevToolsWebContents` forbids reusing a webContents that has navigated, so a second open/close cycle must create a fresh `BrowserWindow`, not reuse the destroyed one.
- **Snap-to-Corner's grey-out after a plain mouse drag** (not a menu click) — the next time the dock menu is opened, the corner the window was dragged to must be greyed out, not just the one most recently snapped-to via the menu.
- **`--dev` mode's auto-opened DevTools** must behave identically to a dock-menu-triggered one — same gate, same cleanup-on-close, same dock-menu label sync — not a second, divergent code path.

---

## Task 1: `WindowManager` app-hidden gate + DevTools state factory

**Files:**
- Modify: `lib/window-manager.js`
- Test: `tests/window-manager.test.js`

**Interfaces:**
- Consumes: none new (pure library change).
- Produces: `new WindowManager({ screen, isAppHidden })` — `isAppHidden` is an optional `() => boolean` predicate (default: `process.platform === 'darwin' && require('electron').app.isHidden()`), consumed by Task 3. `createDevToolsWindowState()`, exported alongside the existing three factories, consumed by Task 3.

- [ ] **Step 1: Write the failing tests**

Add to `tests/window-manager.test.js`:

```js
describe('createDevToolsWindowState', () => {
  test('visible, trackHover false, isDraggable false, linkedTo null', () => {
    const s = createDevToolsWindowState();
    expect(s.visible).toBe(true);
    expect(s.trackHover).toBe(false);
    expect(s.isDraggable).toBe(false);
    expect(s.linkedTo).toBeNull();
    expect(s.group).toBeNull();
  });
});

describe('isAppHidden gate', () => {
  test('register() does not call show() when isAppHidden() returns true', () => {
    const wm = new WindowManager({ screen: makeScreen(), isAppHidden: () => true });
    const w = makeWin();
    wm.register('main', w, createMainWindowState(0, 0, 100, 100)); // visible: true by default
    expect(w._showCount).toBe(0);
  });

  test('register() calls show() normally when isAppHidden() returns false', () => {
    const wm = new WindowManager({ screen: makeScreen(), isAppHidden: () => false });
    const w = makeWin();
    wm.register('main', w, createMainWindowState(0, 0, 100, 100));
    expect(w._showCount).toBe(1);
  });

  test('updateState({visible:true}) suppressed while hidden, and state.visible reflects the suppression', () => {
    const wm = new WindowManager({ screen: makeScreen(), isAppHidden: () => true });
    const w = makeWin();
    wm.register('tooltip', w, createTooltipWindowState('main')); // visible: false by default, no show() yet
    wm.updateState('tooltip', { visible: true });
    expect(w._showCount).toBe(0);
    expect(wm.getState('tooltip').visible).toBe(false);
  });

  test('a later updateState({visible:true}) while unhidden actually shows it', () => {
    let hidden = true;
    const wm = new WindowManager({ screen: makeScreen(), isAppHidden: () => hidden });
    const w = makeWin();
    wm.register('tooltip', w, createTooltipWindowState('main'));
    wm.updateState('tooltip', { visible: true }); // suppressed
    hidden = false;
    wm.updateState('tooltip', { visible: true }); // state.visible was false, so this is a real change
    expect(w._showCount).toBe(1);
    expect(wm.getState('tooltip').visible).toBe(true);
  });

  test('hiding is never suppressed by isAppHidden', () => {
    const wm = new WindowManager({ screen: makeScreen(), isAppHidden: () => true });
    const w = makeWin();
    wm.register('main', w, createMainWindowState(0, 0, 100, 100)); // visible:true, suppressed on register
    wm.updateState('main', { visible: false });
    expect(w._hideCount).toBe(1);
  });

  test('defaults to a no-op (not hidden) when isAppHidden is not provided', () => {
    const wm = new WindowManager({ screen: makeScreen() });
    const w = makeWin();
    wm.register('main', w, createMainWindowState(0, 0, 100, 100));
    expect(w._showCount).toBe(1);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- window-manager`
Expected: FAIL — `createDevToolsWindowState` is not exported, `isAppHidden` option has no effect yet (register always calls show())

- [ ] **Step 3: Implement in `lib/window-manager.js`**

Add `createDevToolsWindowState()` as a fourth factory alongside the existing three, matching `createSubAgentWindowState`'s shape but with `ignoreMouseEvents: false, isDraggable: false, trackHover: false, linkedTo: null, group: null, width: 900, height: 600`.

In the constructor, add `this._isAppHidden = isAppHidden || (() => process.platform === 'darwin' && require('electron').app.isHidden());` alongside the existing `this._screen = screen || require('electron').screen;` line.

Rewrite `_applyVisibility(entry, visible)`: when `visible && this._isAppHidden()`, set `state.visible = false` and `return` (no `.show()` call); otherwise keep the existing show/hide branch unchanged.

Rewrite `_reconcile(entry)` to call `this._applyVisibility(entry, state.visible)` instead of duplicating the show/hide branch, then keep its existing `win.setIgnoreMouseEvents(state.ignoreMouseEvents)` line.

Export `createDevToolsWindowState` from `module.exports` alongside the other three factories.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- window-manager`
Expected: PASS. Also run `npm test` (full suite) to confirm the `_reconcile`/`_applyVisibility` merge didn't change behavior for any existing passing test.

- [ ] **Step 5: Commit**

```bash
git add lib/window-manager.js tests/window-manager.test.js
git commit -m "feat: gate window visibility on isAppHidden; add devtools window state factory"
```

---

## Task 2: DevTools as a managed `BrowserWindow`

**Files:**
- Modify: `main.js` (imports, `createWindow()`'s `--dev` block, a new module-level function)

**Interfaces:**
- Consumes: `createDevToolsWindowState` (Task 1), `wm.register`/`wm.unregister` (existing `WindowManager` API).
- Produces: `openDevToolsWindow()` — module-level function in `main.js`, consumed by Task 3's `toggleDevConsole()`. Module-level `let devtoolsWin = null;`.

No test file covers `main.js` directly (it's the Electron entry point, confirmed no existing `main.test.js`); verification here is manual.

- [ ] **Step 1: Add `createDevToolsWindowState` to the existing import**

`main.js`'s `require('./lib/window-manager')` destructure gains `createDevToolsWindowState`.

- [ ] **Step 2: Implement `openDevToolsWindow()` and the close-cleanup listener**

Add near `createWindow()`:
```js
let devtoolsWin = null;

function openDevToolsWindow() {
  devtoolsWin = new BrowserWindow({ width: 900, height: 600, title: 'DevTools' });
  win.webContents.setDevToolsWebContents(devtoolsWin.webContents);
  win.webContents.openDevTools({ mode: 'detach' });
  wm.register('devtools', devtoolsWin, createDevToolsWindowState());
}
```
Add, once (e.g. right after `createWindow()`'s existing `win.webContents.on('did-finish-load', ...)` listener, inside the same function, after `win` is created):
```js
win.webContents.on('devtools-closed', () => {
  wm.unregister('devtools');
  if (devtoolsWin && !devtoolsWin.isDestroyed()) devtoolsWin.destroy();
  devtoolsWin = null;
});
```

- [ ] **Step 3: Replace the `--dev` auto-open**

In `createWindow()`, replace:
```js
if (IS_DEV) {
  win.webContents.openDevTools({ mode: 'detach' });
}
```
with:
```js
if (IS_DEV) openDevToolsWindow();
```

- [ ] **Step 4: Manually verify**

```bash
npm run dev
```
Expected: a separate DevTools window titled "DevTools" opens (not Chromium's default-styled detached panel — confirm by checking it behaves as a normal, independently-moveable/resizable OS window). Close it via its own window's close button; confirm no error is thrown in the terminal output. Quit and relaunch with `npm run dev` again; confirm DevTools opens cleanly a second time (no stale-reference error from the previous run).

- [ ] **Step 5: Commit**

```bash
git add main.js
git commit -m "feat: render DevTools into a WindowManager-registered BrowserWindow"
```

---

## Task 3: Stateless dock menu, corner grey-out, Dev Console toggle, Quit/Hide-Pet cleanup

**Files:**
- Modify: `main.js` (`buildDockMenu`, `snapToCorner`, `applyConfigHotReload`, `wm.on('drag-ended', ...)`, the `app.whenReady()` startup block, deletion of `petVisible` and its one read site)

**Interfaces:**
- Consumes: `createDevToolsWindowState`/`openDevToolsWindow` (Task 2), `cornerPosition` (already imported from `./lib/window-position`).
- Produces: `buildDockMenu({ devToolsOpen, activeCorner })`, `getActiveCorner()`, `currentDockMenuState()`, `refreshDockMenu()`, `toggleDevConsole()` — all module-level in `main.js`.

No test file covers `main.js` directly; verification here is manual.

- [ ] **Step 1: Delete `petVisible` and its dock-menu item**

Delete `let petVisible = true;` (`main.js:41`).

Delete `main.js:451`'s `if (!petVisible) wm.updateState(sessionId, { visible: false });` (now redundant — Task 1's gate handles this automatically for every new window, including this one).

- [ ] **Step 2: Rewrite `buildDockMenu` as a pure function; add state detection + `toggleDevConsole`**

Replace the existing `buildDockMenu()` with:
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

function toggleDevConsole() {
  if (!win || win.isDestroyed()) return;
  if (win.webContents.isDevToolsOpened()) win.webContents.closeDevTools();
  else openDevToolsWindow();
}
```
This removes the old "Show/Hide Pet" item, its `wm.emit('hide-all'/'show-all')` click handler, and the old custom "Quit" item entirely (native macOS Hide/Show All Windows and Quit cover both, per the design doc's "Approaches considered").

- [ ] **Step 3: Replace all `app.dock.setMenu(buildDockMenu())` call sites with `refreshDockMenu()`**

Three sites: the initial setup inside `app.whenReady().then(...)` (~line 1102), inside `applyConfigHotReload()` (~line 792), and (now removed along with the deleted click handler) the old Hide/Show Pet click handler.

- [ ] **Step 4: Keep the corner grey-out live**

In `snapToCorner()`, after the existing `cfgMgr.saveWindowState({ windowX: nx, windowY: ny });` line, add `refreshDockMenu();`.

In the existing `wm.on('drag-ended', (key, { x, y }) => { if (key === 'main') cfgMgr.saveWindowState({ windowX: x, windowY: y }); });` (`main.js:63-66`), add `refreshDockMenu();` inside the `if (key === 'main')` branch, after the `saveWindowState` call — this keeps the grey-out correct after a plain mouse drag, not just a menu-driven snap.

- [ ] **Step 5: Keep the Dev Console label live when closed via its own window**

In Task 2's `devtools-closed` listener, add `refreshDockMenu();` as its last line. Add a sibling listener: `win.webContents.on('devtools-opened', refreshDockMenu);`.

- [ ] **Step 6: Manually verify**

```bash
npm start
```
- Right-click the dock icon: confirm exactly one Quit (native), no Hide/Show Pet item, a Snap to Corner submenu, and a Show Dev Console item.
- Click a Snap to Corner option: confirm the window moves there, and re-opening the menu shows that corner greyed out (disabled) while the other three stay clickable.
- Drag the window by hand to a different corner (not via the menu): re-open the dock menu and confirm the grey-out followed the drag.
- Click "Show Dev Console": confirm a DevTools window opens and the menu now reads "Hide Dev Console".
- Close that DevTools window via its own close button (not the menu): re-open the dock menu and confirm it reads "Show Dev Console" again.
- Click "Show Dev Console" again (same running session, second open/close cycle): confirm it opens cleanly with no error — this is the `setDevToolsWebContents` "must not have navigated" constraint, exercised in-session rather than across a relaunch.
- Press Cmd+H to hide the app: confirm the pet window (and DevTools, if open) disappear together; click the dock icon to restore and confirm they return.

- [ ] **Step 7: Commit**

```bash
git add main.js
git commit -m "feat: stateless dock menu with corner grey-out and dev console toggle; drop redundant Quit/Hide Pet items"
```
