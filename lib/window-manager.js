'use strict';

const { EventEmitter } = require('events');

class WindowManager extends EventEmitter {
  constructor({ screen, isAppHidden } = {}) {
    super();
    this._entries = new Map(); // key → { win, state }
    this._screen = screen || require('electron').screen;
    this._isAppHidden = isAppHidden || (() => {
      if (process.platform !== 'darwin') return false;
      const { app } = require('electron') || {};
      return !!app && app.isHidden();
    });
    this._intervalId = null;
    this._dragging = new Map(); // key → true

    this.onBeforeTick = () => {};
    this.onAfterTick  = () => {};

    this.on('hide-all', () => {
      const visited = new Set();
      for (const [key, { state }] of this._entries) {
        if (state.linkedTo == null) this._cascade(key, false, visited);
      }
    });

    this.on('show-all', () => {
      const visited = new Set();
      for (const [key, { state }] of this._entries) {
        if (state.linkedTo == null) this._cascade(key, true, visited);
      }
    });

    this.on('drag-start', (key) => {
      const entry = this._entries.get(key);
      if (!entry || !entry.state.isDraggable || entry.win.isDestroyed()) return;
      const { win, state } = entry;
      const cursor = this._screen.getCursorScreenPoint();
      state._dragOffsetX = cursor.x - state.x;
      state._dragOffsetY = cursor.y - state.y;
      this._dragging.set(key, true);
      if (state.ignoreMouseEvents) {
        state.ignoreMouseEvents = false;
        win.setIgnoreMouseEvents(false);
      }
    });

    this.on('drag-stop', (key) => {
      const entry = this._entries.get(key);
      if (!entry || !entry.state.isDraggable) return;
      const { win, state } = entry;
      this._dragging.delete(key);
      if (!state.ignoreMouseEvents) {
        state.ignoreMouseEvents = true;
        if (!win.isDestroyed()) win.setIgnoreMouseEvents(true);
      }
      this.emit('drag-ended', key, { x: state.x, y: state.y });
    });
  }

  register(key, win, state) {
    const entry = { win, state: { ...state } };
    this._entries.set(key, entry);
    this._reconcile(entry);
    this._startLoop();
  }

  unregister(key) {
    this._entries.delete(key);
    this._dragging.delete(key);
    if (this._entries.size === 0) this._stopLoop();
  }

  getState(key) {
    const entry = this._entries.get(key);
    return entry ? { ...entry.state } : null;
  }

  // Lets a caller building a BrowserWindow compute its initial `show`
  // value from this instance's actual state + live gate, at the exact
  // moment of creation — instead of a static show:false guess that
  // register()'s _reconcile()/_applyVisibility() corrects a moment later.
  // Centralized here (rather than inlined at each call site) so the
  // decision logic exists in exactly one place for every current and
  // future window-creation site.
  shouldShowOnCreate(state) {
    return !!state.visible && !this._isAppHidden();
  }

  updateState(key, patch) {
    const entry = this._entries.get(key);
    if (!entry) return;
    const { win, state } = entry;
    if (win.isDestroyed()) return;

    const prevVisible = state.visible;
    const prevX = state.x, prevY = state.y, prevW = state.width, prevH = state.height;
    const prevIgnore = state.ignoreMouseEvents;

    Object.assign(state, patch);

    if (patch.visible === false) {
      // An explicit hide always clears the suppression flag, even when
      // state.visible was already false (e.g. a window suppressed by the
      // app-hidden gate) — otherwise a false→false diff below never calls
      // _applyVisibility, the flag survives, and flushSuppressed() could
      // later re-show a window that was deliberately told to hide for an
      // unrelated reason.
      state._suppressedByHidden = false;
    }

    if (state.visible !== prevVisible) {
      this._applyVisibility(entry, state.visible);
    }
    if (state.x !== prevX || state.y !== prevY || state.width !== prevW || state.height !== prevH) {
      win.setBounds({ x: state.x, y: state.y, width: state.width, height: state.height });
    }
    if (state.ignoreMouseEvents !== prevIgnore) {
      win.setIgnoreMouseEvents(state.ignoreMouseEvents);
    }
  }

  reorder(keys) {
    const next = new Map();
    for (const k of keys) {
      if (this._entries.has(k)) next.set(k, this._entries.get(k));
    }
    for (const [k, v] of this._entries) {
      if (!next.has(k)) next.set(k, v);
    }
    this._entries = next;
  }

  entries() {
    return this._entries.entries();
  }

  entriesByGroup(group) {
    const result = [];
    for (const [key, entry] of this._entries) {
      if (entry.state.group === group) result.push([key, entry]);
    }
    return result[Symbol.iterator]();
  }

  rankGroup(group) {
    const members = [];
    for (const [key, { state }] of this._entries) {
      if (state.group === group) members.push({ key, lastActivity: state.lastActivity });
    }
    members.sort((a, b) => b.lastActivity - a.lastActivity);
    return members.map(m => m.key);
  }

  gcGroup(group, { idleCutoff }) {
    const removed = [];
    for (const [key, { state }] of this._entries) {
      if (state.group === group && state.lastActivity < idleCutoff) {
        removed.push(key);
      }
    }
    for (const key of removed) this.unregister(key);
    return removed;
  }

  _applyVisibility(entry, visible) {
    const { win, state } = entry;
    if (win.isDestroyed()) return;
    if (visible && this._isAppHidden()) {
      state.visible = false;
      state._suppressedByHidden = true;
      return;
    }
    if (visible) {
      state.showInactive ? win.showInactive() : win.show();
    } else {
      win.hide();
    }
    state.visible = visible;
    state._suppressedByHidden = false;
  }

  // Re-attempts every window that was suppressed by the app-hidden gate
  // (above) instead of actually being shown. If the app is still hidden
  // this is a no-op (isAppHidden() still true, _applyVisibility sets the
  // flag again); if the app has become active again, it actually shows the
  // window and clears the flag. Intended to be called from an app-level
  // "became active" hook (see main.js's `did-become-active` listener) — a
  // register()/updateState() site alone can't self-heal this, since nothing
  // else ever re-issues `visible: true` for most window types.
  flushSuppressed() {
    for (const [, entry] of this._entries) {
      if (entry.state._suppressedByHidden) this._applyVisibility(entry, true);
    }
  }

  // A freshly registered window is real (shown, ignoring-mouse, etc.) by
  // default — matching Electron's BrowserWindow — regardless of what its
  // initial state claims. Force the window to match its declared state once,
  // at entry, so every later idempotency guard in this class (which compares
  // against state rather than re-querying the window) is comparing against
  // the truth from the start.
  _reconcile(entry) {
    const { win, state } = entry;
    if (win.isDestroyed()) return;
    this._applyVisibility(entry, state.visible);
    win.setIgnoreMouseEvents(state.ignoreMouseEvents);
  }

  _cascade(key, visible, visited) {
    if (visited.has(key)) return;
    visited.add(key);
    const entry = this._entries.get(key);
    if (!entry) return;
    const { state } = entry;
    // Same reasoning as updateState's explicit-hide clearing above: a hide
    // must clear the suppression flag even when state.visible is already
    // false and the diff check below is a no-op.
    if (!visible) state._suppressedByHidden = false;
    if (!visible || state.autoShow) {
      if (state.visible !== visible) this._applyVisibility(entry, visible);
    }
    for (const [childKey, { state: cs }] of this._entries) {
      if (cs.linkedTo === key) {
        if (!visible) cs._suppressedByHidden = false;
        // For children during hide, always hide. During show, respect autoShow.
        if (!visible || cs.autoShow) {
          const childEntry = this._entries.get(childKey);
          if (childEntry && cs.visible !== visible) {
            this._applyVisibility(childEntry, visible);
          }
        }
        this._cascade(childKey, visible, visited);
      }
    }
  }

  _tick(cursor) {
    this.onBeforeTick(cursor);
    for (const [key, { win, state }] of this._entries) {
      if (win.isDestroyed()) continue;
      if (this._dragging.get(key)) {
        const nx = cursor.x - state._dragOffsetX;
        const ny = cursor.y - state._dragOffsetY;
        if (nx !== state.x || ny !== state.y) {
          state.x = nx; state.y = ny;
          win.setPosition(nx, ny);
        }
        continue;
      }
      if (state.trackHover === false) continue;
      const inside = cursor.x >= state.x && cursor.x <= state.x + state.width
                  && cursor.y >= state.y && cursor.y <= state.y + state.height;
      const shouldIgnore = !inside;
      if (shouldIgnore !== state.ignoreMouseEvents) {
        state.ignoreMouseEvents = shouldIgnore;
        win.setIgnoreMouseEvents(shouldIgnore);
      }
    }
    this.onAfterTick(cursor);
  }

  _startLoop() {
    if (this._intervalId !== null) return;
    this._intervalId = setInterval(() => {
      this._tick(this._screen.getCursorScreenPoint());
    }, 50);
  }

  _stopLoop() {
    if (this._intervalId === null) return;
    clearInterval(this._intervalId);
    this._intervalId = null;
  }
}

function createMainWindowState(x, y, width, height) {
  return {
    // showInactive: true — the main pet window is display-only and must
    // never steal OS focus (win.show() activates the whole app on macOS
    // even for a focusable:false window, which interrupts typing in
    // whatever app the user was actually using).
    visible: true, autoShow: true, showInactive: true,
    ignoreMouseEvents: true, isDraggable: true, trackHover: true,
    x: x || 0, y: y || 0, width: width || 100, height: height || 100,
    group: null, lastActivity: 0, activity: 'active',
    linkedTo: null, zOrder: 1,
    _dragOffsetX: 0, _dragOffsetY: 0,
  };
}

function createTooltipWindowState(parentKey) {
  return {
    visible: false, autoShow: false, showInactive: true,
    ignoreMouseEvents: true, isDraggable: false, trackHover: false,
    x: 0, y: 0, width: 10, height: 10,
    group: null, lastActivity: 0, activity: 'active',
    linkedTo: parentKey || null, zOrder: 2,
    _dragOffsetX: 0, _dragOffsetY: 0,
  };
}

function createDevToolsWindowState() {
  return {
    visible: true, autoShow: true, showInactive: false,
    ignoreMouseEvents: false, isDraggable: false, trackHover: false,
    x: 0, y: 0, width: 900, height: 600,
    group: null, lastActivity: Date.now(), activity: 'active',
    linkedTo: null, zOrder: 1,
    _dragOffsetX: 0, _dragOffsetY: 0,
  };
}

function createSubAgentWindowState(parentKey, group, x, y, width, height) {
  return {
    // showInactive: true — same rationale as the main window: spawning a
    // sub-agent window must not steal focus from whatever app the user is
    // typing in.
    visible: true, autoShow: true, showInactive: true,
    ignoreMouseEvents: true, isDraggable: false, trackHover: true,
    x: x || 0, y: y || 0, width: width || 100, height: height || 100,
    group: group || null, lastActivity: Date.now(), activity: 'active',
    linkedTo: parentKey || null, zOrder: 1,
    _dragOffsetX: 0, _dragOffsetY: 0,
  };
}

module.exports = { WindowManager, createMainWindowState, createTooltipWindowState, createSubAgentWindowState, createDevToolsWindowState };
