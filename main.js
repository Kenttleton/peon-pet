const { app, BrowserWindow, screen, Menu, protocol, net, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const {
  isValidSessionId,
  createSessionTracker,
  rankSessionStates,
  EVENT_TO_ANIM,
} = require('./lib/session-tracker');
const { createFsActivityWatcher } = require('./lib/fs-activity-watcher');
const { createHookListener } = require('./lib/hook-listener');
const { createClaudeCodeAdapter } = require('./lib/claude-code-adapter');
const os = require('os');
const { loadManifestFromDir, resolvePack } = require('./lib/ceap-manifest');
const { migrateLegacyCharacters } = require('./lib/ceap-migration');
const { computeWindowSize } = require('./lib/pet-size');
const { ConfigManager } = require('./lib/config-manager');
const { WindowManager, createMainWindowState, createTooltipWindowState, createSubAgentWindowState, createDevToolsWindowState } = require('./lib/window-manager');
const { withCacheHeaders } = require('./lib/asset-headers');
const { initLogger, tagConsoleMessages } = require('./lib/logger');
const { rankSubagents, reconcileSubagentWindows } = require('./lib/subagent-ranking');
const { resolveSlotPositions } = require('./lib/subagent-layout-engine');
const { loadLayoutFromDir } = require('./lib/subagent-layout-file');
const { getBundledSubagentLayoutsDir, getCustomSubagentLayoutsDir, getHookPortFilePath } = require('./lib/paths');

const cfgMgr = new ConfigManager();
const IS_DEV = process.argv.includes('--dev');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'peon-asset',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

let win;
const subAgentWindows = new Map(); // session_id → BrowserWindow
const dummySessionIds = new Set(); // dev-only: protected from sync cleanup
const SUB_AGENT_TTL_MS = 10 * 60 * 1000; // 10 min — destroy stale windows if SubagentStop never fired

// Tracked roster of known sub-agents, independent of window existence — a
// demoted (ranked-out) sub-agent keeps its entry here (and its activity
// history) even while it has no window; only a real SubagentStop removes
// it (see removeKnownSubagent).
const knownSubagents = new Map(); // parentToolId → { lastActivity: number }
// agentId → the main sessionId it belongs to. Lets the heartbeat below keep
// a main session hot for as long as ITS OWN sub-agent is doing real work —
// not just for an in-flight tool call in the main session's own turn
// (inFlightMainTools, above). This closes the gap inFlightMainTools alone
// doesn't cover: the background `Agent` tool's own tool_use/tool_result
// pair completes almost instantly (it's a fire-and-forget dispatch, not a
// blocking call like `Task`), so inFlightMainTools never holds the session
// open for the actual duration of the background sub-agent's work —
// everything after that point arrives tagged with agentId and, before this
// fix, only ever touched touchSubagentActivity, never the parent session's
// own tracker entry, even though every such event also carries the parent
// sessionId. Confirmed against a real transcript: a `turn_duration` system
// record (→ turn.end) fires with `pendingBackgroundAgentCount: 1` while a
// background Agent dispatch is still running — the parent session's own
// turn genuinely ends; only this map keeps its dot alive afterward.
// Deliberately piggybacks on knownSubagents' own TTL-based liveness (same
// SUB_AGENT_TTL_MS bound used for sub-agent window despawn) rather than
// tracking a parallel staleness window — if sub-agent windows are disabled
// entirely (effectiveSubagentCap() === 0, so touchSubagentActivity never
// populates knownSubagents), this keep-alive doesn't apply either; that's
// an accepted, narrow limitation, not a separate bug. Likewise, 'session.end'
// doesn't proactively tear down a sub-agent whose parent session just ended
// — bounded by the same TTL, and ending a session's own process in practice
// tends to end its spawned sub-agents too, so this is accepted as another
// narrow, self-healing edge rather than extra bookkeeping.
const subagentParentSession = new Map();
let activeSubagentLayout = null; // loaded layout object, set by loadActiveSubagentLayout()

// A second, always-on-top window for the tooltip — an OS window is a hard
// rectangular canvas, so a tooltip drawn *inside* the pet window's own
// bounds can never render past its edge (CSS overflow doesn't apply to
// the platform's own window clipping). Created lazily on first hover;
// resized to fit its content exactly once the tooltip page reports its
// natural size back (see the 'tooltip-size' handler below).
let tooltipWin = null;
let pendingTooltipAnchor = { x: 0, y: 0 };

const wm = new WindowManager();
wm.on('drag-ended', (key, { x, y }) => {
  if (key === 'main') {
    cfgMgr.saveWindowState({ windowX: x, windowY: y });
    refreshDockMenu();
  }
});

function ensureTooltipWindow() {
  if (tooltipWin && !tooltipWin.isDestroyed()) {
    if (!wm.getState('tooltip')) wm.register('tooltip', tooltipWin, createTooltipWindowState('main'));
    return tooltipWin;
  }
  tooltipWin = new BrowserWindow({
    width: 10,
    height: 10,
    show: false,
    transparent: true,
    frame: false,
    roundedCorners: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'renderer', 'tooltip-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  tooltipWin.setIgnoreMouseEvents(true);
  tagConsoleMessages(tooltipWin.webContents, 'tooltip');
  tooltipWin.loadFile('renderer/tooltip.html');
  wm.register('tooltip', tooltipWin, createTooltipWindowState('main'));
  return tooltipWin;
}


// --- Pet system ---
let resolvedPack = null; // { categories, assets } — set once in registerPetProtocol
let scale = 1; // resolved once in app.whenReady, before any window is created
let borderEnabled = false; // resolved once in app.whenReady

// Maps an opaque token -> absolute filesystem path, so the peon-asset://
// protocol never has to parse a real path out of a URL. A `standard: true`
// scheme's "host" goes through Chromium's domain/IPv4 host-parsing rules —
// a bare digit-string host like "6" gets silently rewritten to "0.0.0.6"
// (the IPv4 heuristic), and an absolute path like /Users/Name/... breaks
// outright (slashes aren't legal in a host at all). Either way the
// texture loader has no error callback, so failures are completely
// silent. The token instead lives in the URL's *path*, under a fixed,
// always-safe host — host-parsing quirks never apply to the path.
const assetPathsByToken = new Map();
const assetTokensByPath = new Map(); // absPath -> token, so multiple categories
// sharing one atlas file (the common case) resolve to the same URL and the
// renderer's texture cache dedupes them into a single load.
let nextAssetToken = 0;

function toAssetUrl(absPath) {
  let token = assetTokensByPath.get(absPath);
  if (token === undefined) {
    token = String(nextAssetToken++);
    assetTokensByPath.set(absPath, token);
    assetPathsByToken.set(token, absPath);
  }
  return 'peon-asset://asset/' + token;
}

function toIpcVariant(variant) {
  return { ...variant, url: toAssetUrl(variant.path) };
}

function toIpcAnimations(categories) {
  const out = {};
  for (const [name, variants] of Object.entries(categories)) {
    out[name] = variants.map(toIpcVariant);
  }
  return out;
}

// Borders are an enhancement a pack may or may not include, and the player
// defaults to full-bleed (no border, no frame margin) even when the active
// pack has one — the user opts in via --border or the "border" config
// field. Bare minimum is sleeping+typing; everything else (borders, bg,
// reaction categories) only shows up when actually enabled.
function toIpcAssets(assets, isBorderEnabled) {
  return {
    borders: (isBorderEnabled && assets.borders) ? toIpcVariant(assets.borders) : undefined,
    bg: assets.bg ? toIpcVariant(assets.bg) : undefined,
  };
}

function parseArgPath(flag) {
  const i = process.argv.indexOf(flag);
  return (i !== -1 && process.argv[i + 1]) ? process.argv[i + 1] : null;
}

const argPet = parseArgPath('--pet');

// Resolves the user's size preference: --scale (one-shot override) then the
// "scale" config field (persistent default), then 1. Returns null on an
// invalid value — the caller treats that as a hard error, same as an
// unresolvable --pet, rather than silently falling back to 1.
function resolveScale(cfg) {
  const raw = parseArgPath('--scale') ?? (cfg.scale !== undefined ? String(cfg.scale) : null);
  if (raw === null) return 1;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    console.error(`[peon-pet] Invalid --scale/config "scale" value ${JSON.stringify(raw)} — must be a positive number.`);
    return null;
  }
  return value;
}

// --border is a one-shot override to force borders on for this run; the
// "border" config field is the persistent default. There's no --no-border
// — off is already the default, so overriding "on" back to "off" for one
// run just means not passing --border and leaving the config alone.
function resolveBorderEnabled(cfg) {
  if (process.argv.includes('--border')) return true;
  return typeof cfg.border === 'boolean' ? cfg.border : false;
}

// A border's frame margin (already density-adjusted pixels, per axis — see
// resolvePack's displayMargin) only matters while borders are actually
// enabled (user opt-in) and the active pack actually has one — otherwise
// {x:0, y:0}, so the window never grows to make room for a frame nothing
// will draw.
function activeBorderMargin() {
  return (borderEnabled && resolvedPack.assets.borders?.displayMargin) || { x: 0, y: 0 };
}

function windowSizeForVariant(variant, isSubAgentWindow) {
  const margin = activeBorderMargin();
  // A sub-agent window's size is driven by its own, independently
  // configured subAgentWindowScale — never by the main window's `scale` —
  // per the design's "never multiplied by main_window_scale" constraint.
  const effectiveScale = isSubAgentWindow ? cfgMgr.getAppConfig().subAgentWindowScale : scale;
  const { width, height } = computeWindowSize(variant, {
    marginX: margin.x,
    marginY: margin.y,
    scale: effectiveScale,
    subAgent: isSubAgentWindow,
  });
  return { width: Math.round(width), height: Math.round(height) };
}

function listBundledPetNames(assetsDir) {
  return fs.readdirSync(assetsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => fs.existsSync(path.join(assetsDir, entry.name, 'openpeon.json')))
    .map((entry) => entry.name)
    .sort();
}

// Resolves and loads the active pack into `resolvedPack` + asset token maps.
// Returns { displayName } on success, or null on error. Does NOT touch the
// protocol handler — call this both at startup and on hot-reload.
function reloadPack(cfg) {
  const pet = argPet || cfg.pet || 'orc';
  const assetsDir = path.join(__dirname, 'renderer', 'assets');
  const defaultBundledDir = path.join(assetsDir, 'orc');
  const bundledDir = path.join(assetsDir, pet);
  const petsDir = path.join(os.homedir(), '.openpeon', 'pets');
  const customDir = path.join(petsDir, pet);

  const defaultManifest = loadManifestFromDir(defaultBundledDir);

  let activeManifest = null;
  let activeDir = null;
  let lastError = null;
  try {
    activeManifest = loadManifestFromDir(customDir);
    if (activeManifest) activeDir = customDir;
  } catch (err) {
    console.warn(`[peon-pet] Ignoring invalid custom pack at ${customDir}, trying the bundled pack instead: ${err.message}`);
    lastError = err;
  }
  if (!activeManifest) {
    try {
      activeManifest = loadManifestFromDir(bundledDir);
      if (activeManifest) activeDir = bundledDir;
    } catch (err) {
      lastError = err;
    }
  }

  if (!activeManifest) {
    const available = listBundledPetNames(assetsDir).join(', ');
    const reason = lastError ? lastError.message : `no pack found at ${bundledDir} or ${customDir}`;
    console.error(`[peon-pet] Unknown or invalid pet "${pet}": ${reason}\nAvailable bundled pets: ${available}`);
    return null;
  }

  // Rebuild token maps so new pack assets get fresh URLs. Do NOT reset
  // nextAssetToken: the renderer caches textures by URL, so reusing token
  // numbers (e.g. peon-asset://0) after a pack switch returns stale textures
  // from the old pack. Old tokens are left in the path map so in-flight
  // requests from the previous pack still resolve; they'll go unused.
  assetPathsByToken.clear();
  assetTokensByPath.clear();

  resolvedPack = resolvePack(activeManifest, activeDir, defaultManifest, defaultBundledDir);
  return { displayName: activeManifest.display_name };
}

// Sets up the peon-asset:// protocol handler once at startup.
// The handler closes over the module-level maps, so calling reloadPack()
// later automatically changes what the handler resolves without re-registering.
function registerPetProtocol(cfg) {
  const packInfo = reloadPack(cfg);
  if (!packInfo) return null;

  // Every token this protocol is ever asked for was minted by toAssetUrl()
  // from a path inside resolvedPack, in this same process — the renderer
  // never constructs one itself, so a miss here means a stale/foreign URL.
  protocol.handle('peon-asset', async (request) => {
    const token = new URL(request.url).pathname.replace(/^\//, '');
    const absPath = assetPathsByToken.get(token);
    if (!absPath) {
      return new Response('Not found', { status: 404 });
    }
    const response = await net.fetch('file://' + absPath);
    return withCacheHeaders(response);
  });

  return packInfo;
}

// Loads the active sub-agent layout into `activeSubagentLayout`: the
// user's custom layouts dir takes precedence over the bundled one, and an
// invalid/missing layout falls back to the bundled "radial" layout (which
// is trusted to always be present and valid). Call once at startup
// (alongside reloadPack) and again inside applyConfigHotReload() so
// switching subAgentLayout live takes effect.
function loadActiveSubagentLayout() {
  const { subAgentLayout } = cfgMgr.getAppConfig();
  const customDir = getCustomSubagentLayoutsDir();
  const bundledDir = getBundledSubagentLayoutsDir();
  for (const dir of [customDir, bundledDir]) {
    try {
      const layout = loadLayoutFromDir(dir, subAgentLayout);
      if (layout) { activeSubagentLayout = layout; return; }
    } catch (err) {
      console.warn(`[peon-pet] Ignoring invalid sub-agent layout at ${dir}/${subAgentLayout}.json: ${err.message}`);
    }
  }
  console.warn(`[peon-pet] Sub-agent layout "${subAgentLayout}" not found; falling back to "radial".`);
  activeSubagentLayout = loadLayoutFromDir(bundledDir, 'radial');
}

const tracker = createSessionTracker();
const sessionCwds = new Map();  // session_id → cwd string

// Main-session tool calls currently in flight (tool.start seen, no tool.end/
// tool.failed yet), so the heartbeat can keep a session hot for the whole of
// a long tool call — including a Task/Agent call whose sub-agent is doing
// the work — instead of letting it go warm mid-call because the main
// transcript is silent until the tool returns. Hook- and file-sourced tool
// events carry the same toolUseId, so the two sources dedupe naturally.
const inFlightMainTools = new Map(); // session_id → Set<toolUseId>
// session_id → last time ANY event arrived for that session (main or
// sub-agent scoped). Bounds in-flight keep-alive: a session whose agent died
// mid-tool-call (so its tool.end never comes) stops being held hot once it
// has been completely silent for IN_FLIGHT_MAX_SILENCE_MS.
const lastSessionSignalAt = new Map();
const IN_FLIGHT_MAX_SILENCE_MS = 10 * 60 * 1000;

function clearInFlightMainTools(sessionId) {
  inFlightMainTools.delete(sessionId);
}

// tracker.update, but never moves a session's lastActivity backwards: a
// startup-replayed event stamped with an older mtime (e.g. a sub-agent
// transcript last written before its parent session's) must not demote a
// session already known to be more recent.
function markSessionActive(sessionId, at) {
  const existing = tracker.entries().find(([id]) => id === sessionId);
  if (existing && existing[1].lastActivity > at) return;
  tracker.update(sessionId, at);
}
const remoteSessionIds = new Set();
const remoteLastEvents = new Map();  // session_id → last event string
const remoteLastTimestamps = new Map();  // session_id → last accepted incoming timestamp (ms)

async function readRemoteState(baseUrl) {
  try {
    const res = await net.fetch(`${baseUrl}/state`, { signal: AbortSignal.timeout(150) });
    if (!res.ok) return null;
    return res.json();
  } catch {
    return null;
  }
}

// Positions every live sub-agent window per the active layout, relative to
// the main window's current (live) bounds — called on every roster
// reconciliation and whenever the main window moves or resizes. `ranked`
// only ever has length ≤ effectiveSubagentCap() ≤
// activeSubagentLayout.slots.length, and slot i is assumed to host rank i,
// so positions[i] for i < ranked.length is always the correct, corresponding
// slot — resolving the layout's full slot list every time (rather than just
// ranked.length of it) is cheap at these slot counts and avoids ever having
// to reason about whether truncating the array could orphan a slot whose
// relativeTo chain depends on an index beyond the cut point.
// The sub-agent renderer only ever forwards a 'waking' peon-event (see
// renderer/app.mjs's shouldForwardEvent) and plays it once, permanently,
// right after creation — it never transitions back to 'sleeping' or to
// anything else. So a sub-agent window's real, steady-state on-screen size
// is `waking`'s displayWidth/displayHeight, not `sleeping`'s (CEAP's
// category-fallback rule means a pack missing `waking` entirely just stays
// on `sleeping` forever — handled below by falling back to it). Using
// `sleeping` to compute `subSize` here (as prior code did) sized/positioned
// the window for a size it immediately resizes itself away from via
// resize-pet (which keeps the window's top-left corner fixed, not its
// center), visibly off-centering any pack whose waking/sleeping variants
// differ in size.
function subAgentDisplayVariant() {
  const waking = resolvedPack.categories.waking;
  return (waking && waking[0]) || resolvedPack.categories.sleeping[0];
}

function repositionSubAgentWindows() {
  if (!win || win.isDestroyed()) return;
  const mainBounds = win.getBounds();
  const subSize = windowSizeForVariant(subAgentDisplayVariant(), true);
  const entries = [...knownSubagents.entries()].map(([key, v]) => ({ key, lastActivity: v.lastActivity }));
  const ranked = rankSubagents(entries, effectiveSubagentCap()).filter((key) => subAgentWindows.has(key));
  const positions = resolveSlotPositions(activeSubagentLayout, { mainBounds, subSize });
  ranked.forEach((sessionId, i) => {
    const subWin = subAgentWindows.get(sessionId);
    if (subWin && !subWin.isDestroyed()) {
      wm.updateState(sessionId, { x: Math.round(positions[i].topLeftX), y: Math.round(positions[i].topLeftY) });
    }
  });
  applySubagentZOrder(ranked, positions);
}

// Stacks every live window (main + ranked sub-agents) by the layout's
// resolved z, lowest first, then raises each one above the previous so the
// final on-screen order matches the layout's intended stacking regardless
// of creation order.
//
// Two guards against windows that shouldn't be touched:
// - `!win.isDestroyed()` (main may already be gone during app-quit teardown
//   — a sub-agent window's own 'closed' handler calls repositionSubAgentWindows
//   again after main's 'closed' handler has already destroyed everything).
// - Only windows wm currently tracks as visible (`wm.getState(key)?.visible`)
//   — on macOS, moveAbove shares its underlying window-ordering call with
//   bringing a window to front, so calling it on a window the dock's "Hide
//   Pet" action hid would silently reshow it even though wm still records
//   it as hidden.
function applySubagentZOrder(rankedKeys, positions) {
  if (!win || win.isDestroyed()) return;
  const entries = [{ key: 'main', win, z: 0 }, ...rankedKeys.map((key, i) => ({ key, win: subAgentWindows.get(key), z: positions[i].z }))]
    .filter(e => e.win && !e.win.isDestroyed() && wm.getState(e.key)?.visible);
  entries.sort((a, b) => a.z - b.z);
  for (let i = 1; i < entries.length; i++) entries[i].win.moveAbove(entries[i - 1].win.getMediaSourceId());
}

function createSubAgentWindow(sessionId) {
  if (subAgentWindows.has(sessionId)) return;

  const { width: subW, height: subH } = windowSizeForVariant(subAgentDisplayVariant(), true);
  const initialState = createSubAgentWindowState('main', 'subagent-pet', 20, 0, subW, subH);

  const subWin = new BrowserWindow({
    width: subW,
    height: subH,
    x: 20,
    y: 0, // provisional — repositionSubAgentWindows() below fixes this immediately
    // Always false: Electron's `show` constructor option has no inactive
    // variant, so show:true here would steal OS focus exactly like a raw
    // win.show() call does, before register()'s _reconcile() ever runs.
    // register(key, win, initialState) below reveals it correctly instead
    // (via _applyVisibility -> showInactive(), since this state's
    // showInactive is true), synchronously, in the same tick — so there is
    // no flash, just no stolen focus.
    show: false,
    transparent: true,
    frame: false,
    roundedCorners: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  subWin.setIgnoreMouseEvents(true);
  tagConsoleMessages(subWin.webContents, `subagent:${sessionId}`);

  subWin.loadFile('renderer/index.html', IS_DEV ? { query: { debug: '1' } } : undefined);

  subWin.webContents.once('did-finish-load', () => {
    subWin.webContents.send('peon-config', {
      subAgent: true,
      // The renderer sizes its sprite from this `scale` field via
      // window.peonBridge.computeWindowSize — it must be the sub-agent's
      // own subAgentWindowScale, matching windowSizeForVariant's OS-window
      // sizing above, not the main window's shared `scale`.
      scale: cfgMgr.getAppConfig().subAgentWindowScale,
      animations: toIpcAnimations(resolvedPack.categories),
      assets: toIpcAssets(resolvedPack.assets, borderEnabled),
      dotColors: resolvedPack.dotColors,
    });
    subWin.webContents.send('peon-event', { anim: 'waking', event: 'SessionStart' });
  });

  // Don't quit app when sub-agent window closes
  subWin.on('closed', () => {
    subAgentWindows.delete(sessionId);
    wm.unregister(sessionId);
    repositionSubAgentWindows();
  });

  subAgentWindows.set(sessionId, subWin);
  wm.register(sessionId, subWin, initialState);
  repositionSubAgentWindows();
}

function destroySubAgentWindow(sessionId) {
  const subWin = subAgentWindows.get(sessionId);
  if (subWin && !subWin.isDestroyed()) {
    subWin.destroy();
  }
  subAgentWindows.delete(sessionId);
  wm.unregister(sessionId);
  repositionSubAgentWindows();
}

// --- Sub-agent roster (Task 8) ---
// Effective cap on live sub-agent windows: the active layout's slot count,
// further clamped by the user's configured subAgentLimit (null = unlimited,
// 0 = no sub-agent windows at all).
function effectiveSubagentCap() {
  const { subAgentLimit } = cfgMgr.getAppConfig();
  const layoutSlots = activeSubagentLayout.slots.length;
  return subAgentLimit === null ? layoutSlots : Math.min(layoutSlots, subAgentLimit);
}

// Records activity for a sub-agent and reconciles the roster against the
// current cap. Short-circuits entirely when the cap is 0 — not just to
// avoid creating a window, but to avoid ever adding this parentToolId to
// knownSubagents (and therefore avoid reconcileSubagentRoster's work)
// while sub-agent windows are fully disabled.
function touchSubagentActivity(parentToolId, at = Date.now()) {
  if (effectiveSubagentCap() === 0) return;
  knownSubagents.set(parentToolId, { lastActivity: at });
  reconcileSubagentRoster();
}

// Removes a sub-agent from the roster entirely — the only path that should
// ever delete a knownSubagents entry (a demoted-but-still-tracked sub-agent
// must keep its activity history; see reconcileSubagentRoster below).
function removeKnownSubagent(parentToolId) {
  knownSubagents.delete(parentToolId);
  subagentParentSession.delete(parentToolId);
  destroySubAgentWindow(parentToolId);
  reconcileSubagentRoster();
}

// Re-ranks the known roster against the current cap and brings the set of
// live windows in line with it. A sub-agent ranked out of the top
// maxSlots only loses its window (toDestroy → destroySubAgentWindow) — it
// stays in knownSubagents so its activity history survives, and it can
// regain a window later without looking like a brand-new sub-agent.
function reconcileSubagentRoster() {
  const maxSlots = effectiveSubagentCap();
  const entries = [...knownSubagents.entries()].map(([key, v]) => ({ key, lastActivity: v.lastActivity }));
  const ranked = rankSubagents(entries, maxSlots);
  const { toCreate, toDestroy } = reconcileSubagentWindows([...subAgentWindows.keys()], ranked);
  for (const key of toDestroy) destroySubAgentWindow(key);
  for (const key of toCreate) createSubAgentWindow(key);
  repositionSubAgentWindows();
}

// Handles one common-vocabulary activity event (see lib/activity-events.js)
// from claudeAdapter's 'activity-event' bus — the single dispatch point
// every agent adapter's events flow through, replacing the old
// handleSessionEvent (which consumed JsonlWatcher's Claude-Code-shaped
// SessionStart/SessionSeen/... events directly). sessionId is always the
// main session's id, even for a sub-agent-scoped event (tool.start/end,
// activity.seen, subagent.start/stop) — agentId is what identifies the
// sub-agent itself.
function handleActivityEvent(event) {
  if (!isValidSessionId(event.sessionId)) return;

  const now = Date.now();
  // When the activity actually happened. Live events carry no timestamp
  // (they happened now); events from the adapter's startup replay of a
  // recent transcript carry the file's mtime, so replayed history is
  // anchored to when it was really written — not restarted at launch time.
  // This matters most for the in-flight keep-alive below: a replayed
  // trailing tool_use with no tool_result (a session killed mid-tool-call
  // before launch) must only get what's left of its
  // IN_FLIGHT_MAX_SILENCE_MS budget as measured from the file's mtime,
  // exactly as if the app had been running all along — not a fresh window.
  const at = typeof event.timestamp === 'number' ? Math.min(event.timestamp, now) : now;
  lastSessionSignalAt.set(event.sessionId, Math.max(lastSessionSignalAt.get(event.sessionId) || 0, at));

  switch (event.type) {
    case 'session.start': {
      // Deduplicate /resume: if exactly one session was seen <5s ago, replace it
      const existing = tracker.entries();
      const isNew = !existing.some(([id]) => id === event.sessionId);
      if (isNew && existing.length === 1) {
        const [oldId, oldEntry] = existing[0];
        if ((now - oldEntry.lastActivity) < 5000) tracker.remove(oldId);
      }
      markSessionActive(event.sessionId, at);
      if (event.cwd) sessionCwds.set(event.sessionId, event.cwd);
      break;
    }
    case 'state.sync':
      // File existed at startup: register silently, no animation, no dedup.
      // Stamped with when the session was really last active (the adapter
      // supplies the transcript's mtime), not "now".
      markSessionActive(event.sessionId, at);
      if (event.cwd) sessionCwds.set(event.sessionId, event.cwd);
      break;
    case 'session.end':
      tracker.remove(event.sessionId);
      sessionCwds.delete(event.sessionId);
      clearInFlightMainTools(event.sessionId);
      lastSessionSignalAt.delete(event.sessionId);
      break;
    case 'prompt.submit':
      // A fresh prompt never carries forward stale in-flight state (e.g.
      // from an app restart mid-tool-call).
      clearInFlightMainTools(event.sessionId);
      markSessionActive(event.sessionId, at);
      break;
    case 'tool.start':
      if (event.agentId) {
        subagentParentSession.set(event.agentId, event.sessionId);
        touchSubagentActivity(event.agentId, at);
      } else {
        if (event.toolUseId) {
          let set = inFlightMainTools.get(event.sessionId);
          if (!set) { set = new Set(); inFlightMainTools.set(event.sessionId, set); }
          set.add(event.toolUseId);
        }
        markSessionActive(event.sessionId, at);
      }
      break;
    case 'tool.end':
    case 'tool.failed':
      // Inverse of tool.start: only the main-session (no-agentId) case needs
      // explicit bookkeeping here — a sub-agent's own aliveness is already
      // covered by its other events (tool.start/activity.seen).
      if (!event.agentId) {
        const set = inFlightMainTools.get(event.sessionId);
        if (set && event.toolUseId) {
          set.delete(event.toolUseId);
          if (set.size === 0) inFlightMainTools.delete(event.sessionId);
        }
        if (event.type === 'tool.end') markSessionActive(event.sessionId, at);
      }
      break;
    case 'turn.end':
      // sendSessionUpdate's own tick logic would eventually reflect this too,
      // but a turn finishing is itself activity — update explicitly so it
      // counts right away. Nothing is legitimately still in flight once
      // the turn is over.
      clearInFlightMainTools(event.sessionId);
      markSessionActive(event.sessionId, at);
      break;
    case 'subagent.start':
      subagentParentSession.set(event.agentId, event.sessionId);
      touchSubagentActivity(event.agentId, at);
      break;
    case 'subagent.stop':
      removeKnownSubagent(event.agentId);
      break;
    case 'activity.seen':
      if (event.agentId) {
        subagentParentSession.set(event.agentId, event.sessionId);
        touchSubagentActivity(event.agentId, at);
      } else markSessionActive(event.sessionId, at);
      break;
    // 'permission.required' / 'compact.start': animation only (via
    // EVENT_TO_ANIM below) — no tracker/roster bookkeeping. ('tool.failed'
    // only clears its in-flight entry above, then animates.)
  }

  sendSessionUpdate(now);

  const anim = EVENT_TO_ANIM[event.type];
  if (anim && win && !win.isDestroyed()) {
    win.webContents.send('peon-event', { anim, event: event.type });
  }
}

function sendSessionUpdate(now) {
  if (!win || win.isDestroyed()) return;
  tracker.tick(now, cfgMgr.getAppConfig());
  const sessions = rankSessionStates(tracker.entries(), 10);
  win.webContents.send('session-update', {
    sessions: sessions.map(s => ({
      ...s,
      cwd: sessionCwds.get(s.id) || null,
      name: sessionCwds.get(s.id) ? path.basename(sessionCwds.get(s.id)) : null,
    })),
  });
}

function syncRemoteSessionsToTracker(state) {
  if (!state || !state.sessions) return;
  const now = Date.now();
  const incoming = state.sessions;

  for (const [sid, entry] of Object.entries(incoming)) {
    if (!isValidSessionId(sid)) continue;
    const incomingMs = entry.timestamp * 1000; // relay uses Unix seconds
    const lastAccepted = remoteLastTimestamps.get(sid);
    if (lastAccepted === undefined || incomingMs > lastAccepted) {
      tracker.update(sid, incomingMs);
      remoteLastTimestamps.set(sid, incomingMs);
    }
    if (entry.cwd) sessionCwds.set(sid, entry.cwd);
    remoteSessionIds.add(sid);
    const anim = EVENT_TO_ANIM[entry.event];
    if (anim && entry.event !== remoteLastEvents.get(sid)) {
      remoteLastEvents.set(sid, entry.event);
      if (win && !win.isDestroyed()) win.webContents.send('peon-event', { anim, event: entry.event });
    }
  }

  for (const sid of [...remoteSessionIds]) {
    if (!incoming[sid]) {
      tracker.remove(sid);
      sessionCwds.delete(sid);
      remoteSessionIds.delete(sid);
      remoteLastEvents.delete(sid);
      remoteLastTimestamps.delete(sid);
    }
  }

  sendSessionUpdate(now);
}

let fsWatcher = null;
let hookListener = null;
let claudeAdapter = null;
let activityWatchersStarted = false;
let heartbeatInterval = null;
let remoteInterval = null;

// Constructs and starts the agent-agnostic activity-detection pieces
// (fsWatcher/hookListener/claudeAdapter) exactly once per process. Unlike
// startPolling() below (which intentionally resets session-tracking state
// on every renderer reload), these three are persistent singletons for the
// life of the app: in particular, the hook listener's port is written once
// to the well-known port file that bin/peon-pet-claude-hook.js reads, and
// restarting the listener on every reload would both hand out a new port
// that file no longer matches at the moment a hook fires, and leak the
// previous HTTP server. Guarded so a second call (e.g. from a future
// caller) is a safe no-op.
async function startActivityWatchers() {
  if (activityWatchersStarted) return;
  activityWatchersStarted = true;

  fsWatcher = createFsActivityWatcher();
  hookListener = createHookListener();
  claudeAdapter = createClaudeCodeAdapter({ fsWatcher, hookListener });

  claudeAdapter.on('activity-event', handleActivityEvent);

  claudeAdapter.start();
  await fsWatcher.start();
  await hookListener.start();

  const portFilePath = getHookPortFilePath();
  fs.mkdirSync(path.dirname(portFilePath), { recursive: true });
  fs.writeFileSync(portFilePath, JSON.stringify({ port: hookListener.port }), 'utf8');
}

function startPolling() {
  const remoteUrl = cfgMgr.getAppConfig().remoteUrl;

  // This runs on every renderer load (first boot and any later DevTools
  // reload alike), not just once — but unlike the old JsonlWatcher-based
  // version, it must NOT clear tracker/sessionCwds/the remote-tracking
  // maps here. Those clears used to be safe because a brand-new
  // JsonlWatcher was reconstructed right alongside them and immediately
  // redid a full startup scan, repopulating everything within moments.
  // fsWatcher/hookListener/claudeAdapter are now process-lifetime
  // singletons (see startActivityWatchers) — their one-time startup scan
  // already happened once at app boot and never fires again — so clearing
  // this state on a same-process reload would wipe every current
  // session's dot with nothing left to rebuild it until that session's
  // *next* real activity. Only the heartbeat/remote-sync intervals get
  // reset here; session-tracking state is left untouched.
  if (heartbeatInterval) clearInterval(heartbeatInterval);
  if (remoteInterval) clearInterval(remoteInterval);
  sendSessionUpdate(Date.now());

  // Heartbeat: advance each session's hot/warm/cold phase (a single tick
  // advances a session at most one phase forward — see advanceEntry in
  // lib/session-tracker.js; a session left unattended long enough to span
  // several phase boundaries, e.g. after the app was asleep, catches up
  // gradually, one phase per subsequent tick, not instantly) and remove any
  // session that has exceeded its cold budget — this is the only place
  // phase advancement/pruning happens, so a cold dot clears on its own
  // timer instead of waiting on the next unrelated session event to
  // trigger a check.
  // Also runs the TTL sweep for sub-agent windows whose SubagentStop never fired.
  heartbeatInterval = setInterval(() => {
    const now = Date.now();
    // Sweep knownSubagents directly by each entry's OWN lastActivity (the
    // timestamp touchSubagentActivity records on every subagent.start/
    // activity.seen) — not wm's per-window state.lastActivity, which is
    // set once at window-creation time and never updated again, so it
    // would both (a) falsely sweep an actively-working sub-agent whose
    // window has simply been open for 10+ minutes, and (b) never see a
    // demoted sub-agent at all, since a demoted entry has no window for wm
    // to track. knownSubagents is the only roster that covers both a
    // windowed and a window-less (demoted) sub-agent, so it's the only
    // correct TTL source; wm.gcGroup('subagent-pet', ...) is removed as
    // redundant now that this covers everything it did (verified
    // 'subagent-pet' is the only group ever passed to gcGroup in this
    // codebase).
    // Route through removeKnownSubagent (not a manual destroy +
    // subAgentWindows.delete) so a TTL-expired sub-agent also loses its
    // knownSubagents roster entry — otherwise it stays a ranking
    // candidate forever and a later, unrelated reconcileSubagentRoster
    // call (another sub-agent's activity, or a config hot-reload) could
    // resurrect a window for a session that has actually ended.
    const staleSubagentKeys = [];
    for (const [key, entry] of knownSubagents) {
      if (now - entry.lastActivity > SUB_AGENT_TTL_MS) staleSubagentKeys.push(key);
    }
    for (const key of staleSubagentKeys) removeKnownSubagent(key);

    // Keep a main session hot for as long as it has a sub-agent still in
    // knownSubagents (the stale sweep above already pruned anything whose
    // SUB_AGENT_TTL_MS expired) — e.g. a background `Agent` dispatch whose
    // own tool_use/tool_result pair already completed, so inFlightMainTools
    // below never holds it. subagentParentSession maps the sub-agent's
    // agentId back to the main session it belongs to; if sub-agent windows
    // are disabled (effectiveSubagentCap() === 0), knownSubagents is never
    // populated and this loop simply has nothing to do, same as it always
    // did.
    for (const agentId of knownSubagents.keys()) {
      const parentSessionId = subagentParentSession.get(agentId);
      if (parentSessionId) tracker.update(parentSessionId, now);
    }

    // Keep a session hot for as long as it has a main-session tool call
    // outstanding (the in-flight-tool case the old getActiveSessionIds()
    // heartbeat used to cover) — bounded by IN_FLIGHT_MAX_SILENCE_MS of
    // total silence, so a session whose agent died mid-call still cools.
    for (const [sessionId, toolIds] of inFlightMainTools) {
      const silentFor = now - (lastSessionSignalAt.get(sessionId) || 0);
      if (toolIds.size === 0 || silentFor > IN_FLIGHT_MAX_SILENCE_MS) {
        inFlightMainTools.delete(sessionId);
        continue;
      }
      tracker.update(sessionId, now);
    }

    tracker.tick(now, cfgMgr.getAppConfig());
    for (const id of sessionCwds.keys()) {
      if (!tracker.entries().some(([sid]) => sid === id)) sessionCwds.delete(id);
    }
    for (const id of lastSessionSignalAt.keys()) {
      if (!inFlightMainTools.has(id) && !tracker.entries().some(([sid]) => sid === id)) lastSessionSignalAt.delete(id);
    }

    sendSessionUpdate(now);
  }, 5000);

  // Remote relay sync (less frequent, not time-critical)
  remoteInterval = setInterval(async () => {
    syncRemoteSessionsToTracker(await readRemoteState(remoteUrl));
  }, 5000);
}

// --- Drag state ---
// drag-start/drag-stop fire from whichever window's renderer the user
// actually clicked — main or a sub-agent, since app.mjs wires the same
// pointerdown/up listeners in every window regardless of subAgent status.
// Resolving event.sender to the right WindowManager key (instead of
// hardcoding 'main') matters even though sub-agent windows aren't
// draggable (isDraggable: false, so wm's own 'drag-start' handler no-ops
// for them): previously every drag-start was blindly applied to 'main'
// no matter which window sent it, so clicking a sub-agent silently
// hijacked the main window into a drag it never locally started —
// its own renderer's `dragging` flag stayed false, so the real mouseup
// (delivered to whichever window the cursor ends up over) never matched
// a pending drag there, 'drag-stop' was never sent, and the WindowManager
// kept moving 'main' to follow the cursor forever.
function keyForSender(sender) {
  if (win && !win.isDestroyed() && win.webContents === sender) return 'main';
  for (const [sessionId, subWin] of subAgentWindows) {
    if (!subWin.isDestroyed() && subWin.webContents === sender) return sessionId;
  }
  return null;
}

ipcMain.on('drag-start', (event) => {
  const key = keyForSender(event.sender);
  if (key) wm.emit('drag-start', key);
});

ipcMain.on('drag-stop', (event) => {
  const key = keyForSender(event.sender);
  if (key) wm.emit('drag-stop', key);
});

ipcMain.on('show-tooltip', (_event, { html, x, y }) => {
  const tw = ensureTooltipWindow();
  pendingTooltipAnchor = { x, y };
  tw.webContents.send('tooltip-show', html);
});

ipcMain.on('hide-tooltip', () => {
  wm.updateState('tooltip', { visible: false });
});

// The tooltip page reports its natural content size after every update
// (see renderer/tooltip.js) — only then do we know the right window size,
// so showing happens here rather than in the 'show-tooltip' handler above.
ipcMain.on('tooltip-size', (_event, { width, height }) => {
  if (!tooltipWin || tooltipWin.isDestroyed()) return;
  const { width: screenW, height: screenH } = screen.getPrimaryDisplay().workAreaSize;
  const x = Math.round(Math.min(pendingTooltipAnchor.x, screenW - width - 2));
  const y = Math.round(Math.min(pendingTooltipAnchor.y, screenH - height - 2));
  wm.updateState('tooltip', { x, y, width, height, visible: true });
});

function snapToCorner(corner) {
  if (!win || win.isDestroyed()) return;
  const [w, h] = win.getSize();
  const display = screen.getDisplayNearestPoint({ x: win.getPosition()[0], y: win.getPosition()[1] });
  const { x, y } = cornerPosition(corner, display.workArea.width, display.workArea.height, w, h);
  const nx = display.workArea.x + x;
  const ny = display.workArea.y + y;
  wm.updateState('main', { x: nx, y: ny });
  cfgMgr.saveWindowState({ windowX: nx, windowY: ny });
  refreshDockMenu();
}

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
    devToolsOpen,
    activeCorner: getActiveCorner(),
  };
}

function refreshDockMenu() {
  if (process.platform === 'darwin') app.dock.setMenu(buildDockMenu(currentDockMenuState()));
}

function toggleDevConsole() {
  if (!win || win.isDestroyed()) return;
  // win.webContents.closeDevTools() is a no-op once the DevTools UI has
  // been redirected into an external window via setDevToolsWebContents
  // (verified empirically — it neither closes the window nor fires
  // devtools-closed). Closing devtoolsWin itself is what actually detaches
  // DevTools and fires devtools-closed on win.webContents, same as the
  // user closing it by hand. But devToolsOpen can also become true via a
  // path that never went through openDevToolsWindow() at all — e.g.
  // Electron's default "Toggle Developer Tools" menu-bar item/shortcut,
  // which this app never disables — in which case devtoolsWin stays null
  // and there is nothing to .close(). closeDevTools() does work for that
  // undetached path, so fall back to it when devtoolsWin isn't the one
  // that's actually open.
  if (devToolsOpen) {
    if (devtoolsWin && !devtoolsWin.isDestroyed()) devtoolsWin.close();
    else win.webContents.closeDevTools();
  } else {
    openDevToolsWindow();
  }
}

const { WIN_MARGIN, cornerPosition } = require('./lib/window-position');

// Applies a config update in-place: re-resolves pack/scale/border and pushes
// new peon-config to all live windows. No restart needed for any setting.
async function applyConfigHotReload() {
  const cfg = cfgMgr.getRaw();
  const newScale = resolveScale(cfg);
  if (newScale !== null) scale = newScale;
  borderEnabled = resolveBorderEnabled(cfg);

  const packInfo = reloadPack(cfg);
  if (packInfo) {
    app.setName(packInfo.displayName);
    if (process.platform === 'darwin') {
      refreshDockMenu();
      setupDockIcon();
    }
  }

  // Re-resolve the active sub-agent layout (subAgentLayout may have
  // changed) and re-reconcile the roster against the (possibly changed)
  // subAgentLimit/layout slot count, so a live `subagent-layout`/
  // `subagent-limit` change takes effect immediately rather than waiting
  // for the next SubagentActivity/SubagentStart/SubagentStop event.
  loadActiveSubagentLayout();
  reconcileSubagentRoster();

  const ipcConfig = {
    subAgent: false,
    scale,
    animations: toIpcAnimations(resolvedPack.categories),
    assets: toIpcAssets(resolvedPack.assets, borderEnabled),
    dotColors: resolvedPack.dotColors,
    cornerRadius: cfg.cornerRadius ?? 0,
  };
  if (win && !win.isDestroyed()) {
    win.webContents.send('peon-config', ipcConfig);
  }
  for (const [, subWin] of subAgentWindows) {
    if (!subWin.isDestroyed()) {
      subWin.webContents.send('peon-config', {
        ...ipcConfig,
        subAgent: true,
        // Same reasoning as the initial spawn's peon-config send: a
        // sub-agent's sprite/window size must track its own
        // subAgentWindowScale, never the main window's shared `scale`.
        // Call cfgMgr.getAppConfig() (not a hand-duplicated `?? 0.5`
        // against `cfg`, which is unnormalized cfgMgr.getRaw()) so this
        // stays in sync with ConfigManager's own default automatically.
        scale: cfgMgr.getAppConfig().subAgentWindowScale,
      });
    }
  }

  // Restart remote polling if the URL changed
  if (remoteInterval) {
    clearInterval(remoteInterval);
    const remoteUrl = cfg.remoteUrl || 'http://127.0.0.1:19998';
    remoteInterval = setInterval(async () => {
      syncRemoteSessionsToTracker(await readRemoteState(remoteUrl));
    }, 5000);
  }
}

// Watches the config file for changes and applies them in-place.
// Watching the directory (not the file) handles atomic writes that replace
// the file rather than modifying it in place. A 1 s debounce covers both
// rapid CLI commands and editors that emit multiple events per save.
//
// Window position/snapCorner (saveWindowState, e.g. on drag-stop) lives in
// the same file as pack/scale/border/etc (saveAppConfig), so every drag
// otherwise triggered a full applyConfigHotReload() — reloadPack() +
// re-sending peon-config, which makes the renderer tear down and recreate
// every sprite/texture (see renderer-player-rewrite spec's "uniform
// teardown" design) for a change that never touched any of that. Comparing
// getAppConfig() before/after the write limits the reload to writes that
// actually changed something the renderer needs to know about.
function watchConfig() {
  const userDataDir = app.getPath('userData');
  let reloadTimer = null;
  let lastAppConfig = JSON.stringify(cfgMgr.getAppConfig());
  try {
    fs.watch(userDataDir, { persistent: false }, (event, filename) => {
      if (filename !== 'peon-pet-config.json') return;
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        const nextAppConfig = JSON.stringify(cfgMgr.getAppConfig());
        if (nextAppConfig === lastAppConfig) return; // window-state-only write — no visual change needed
        lastAppConfig = nextAppConfig;
        applyConfigHotReload();
      }, 1000);
    });
  } catch {}
}

// Sets the macOS dock icon from the pack's `assets.icons` entry.
//
// When the resolved entry has a `sizeMap`, picks the best PNG for the
// current display scale factor by parsing the macOS ICNS key convention
// (`icon_NxN` = @1x, `icon_NxN@2x` = @2x). Falls back to the entry's
// default `path` when no size map is present or no match is found.
// The `scaleFactor` passed to `createFromBuffer` tells Electron the logical
// size of the PNG so it renders at the correct physical size on Retina.
async function setupDockIcon() {
  if (process.platform !== 'darwin') return;
  const iconEntry = resolvedPack?.assets?.icons;
  if (!iconEntry) return;

  const { nativeImage } = require('electron');
  const { scaleFactor } = screen.getPrimaryDisplay();

  // Parse icon_WxH or icon_WxH@2x → { px, scale }
  function parseIconKey(key) {
    const m = key.match(/^icon_(\d+)x\d+(@2x)?$/);
    if (!m) return null;
    return { px: parseInt(m[1], 10), scale: m[2] ? 2 : 1 };
  }

  let iconPath = iconEntry.path;
  let iconScale = scaleFactor;

  if (iconEntry.sizeMap) {
    // Find the best size key for the current scale factor:
    // prefer an @2x key whose @1x pt matches the display scale, falling
    // back to the largest available size.
    const candidates = Object.entries(iconEntry.sizeMap)
      .filter(([k]) => k !== 'default')
      .map(([k, v]) => ({ key: k, ...parseIconKey(k), ...v }))
      .filter(c => c.px !== null);

    // Sort by pixel size ascending
    candidates.sort((a, b) => a.px - b.px);

    // On a 2× display prefer @2x keys; on 1× prefer @1x; pick largest that matches
    const preferred = candidates.filter(c => c.scale === Math.round(scaleFactor)).pop()
      || candidates[candidates.length - 1];

    if (preferred) {
      iconPath  = preferred.path;
      iconScale = preferred.scale;
    }
  }

  app.dock.setIcon(nativeImage.createFromBuffer(fs.readFileSync(iconPath), { scaleFactor: iconScale }));
}

let devtoolsWin = null;
// Tracked separately from webContents.isDevToolsOpened(): that query
// reports false while DevTools is rendered into a redirected BrowserWindow
// via setDevToolsWebContents (verified empirically — the devtools-opened/
// devtools-closed events still fire correctly in that configuration, so
// they're the reliable source of truth here).
let devToolsOpen = false;

function openDevToolsWindow() {
  // Guard against a double-open race: the async 'devtools-opened' event is
  // the only thing that flips devToolsOpen, so a fast repeat click (or a
  // second call landing while --dev's auto-open is still in flight) could
  // otherwise orphan the first window — never destroyed, no longer tracked.
  // Routed through wm.updateState (not devtoolsWin.focus() directly) so a
  // suppressed (app-hidden) devtoolsWin stays correctly suppressed instead
  // of being forced visible outside WindowManager's gate; when the app is
  // not hidden this still shows+focuses it, same as a direct .focus() would.
  if (devtoolsWin && !devtoolsWin.isDestroyed()) {
    wm.updateState('devtools', { visible: true });
    return;
  }

  const initialState = createDevToolsWindowState();
  // Always false — register(...) below reveals it correctly instead (via
  // _applyVisibility, respecting the live app-hidden gate same as any
  // other window). Empirically verified (standalone Electron script) that
  // show:false + setDevToolsWebContents + openDevTools({mode:'detach'})
  // compose correctly: the window stays invisible through the whole open
  // sequence until _applyVisibility actually shows it.
  devtoolsWin = new BrowserWindow({
    width: 900, height: 600, title: 'DevTools',
    show: false,
  });
  win.webContents.setDevToolsWebContents(devtoolsWin.webContents);
  win.webContents.openDevTools({ mode: 'detach' });
  wm.register('devtools', devtoolsWin, initialState);
}

function createWindow() {
  const ws = cfgMgr.getWindowState();
  const sleepingVariant = resolvedPack.categories.sleeping[0];
  const { width: petW, height: petH } = windowSizeForVariant(sleepingVariant, false);
  let x, y;
  if (ws.windowX !== undefined && ws.windowY !== undefined) {
    x = ws.windowX;
    y = ws.windowY;
  } else {
    const { width: screenW, height: screenH } = screen.getPrimaryDisplay().workAreaSize;
    ({ x, y } = cornerPosition('bottom-left', screenW, screenH, petW, petH));
  }

  win = new BrowserWindow({
    width: petW,
    height: petH,
    x,
    y,
    // False always: Electron's `show` constructor option has no inactive
    // variant, so show:true (the default) would steal OS focus at app
    // launch exactly like a raw win.show() call does. wm.register(...)
    // below reveals it correctly instead (showInactive(), since this
    // state's showInactive is true), synchronously in the same tick.
    show: false,
    transparent: true,
    frame: false,
    roundedCorners: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.setIgnoreMouseEvents(true);
  tagConsoleMessages(win.webContents, 'main');

  win.loadFile('renderer/index.html', IS_DEV ? { query: { debug: '1' } } : undefined);

  wm.register('main', win, createMainWindowState(x, y, petW, petH));

  // Sub-agent positions are resolved relative to the main window's live
  // bounds (see repositionSubAgentWindows), so both a drag (move) and a
  // scale change (resize) must re-run it — a resize-only change (no move)
  // would otherwise leave sub-agents anchored to the old main size/position.
  win.on('move', repositionSubAgentWindows);
  win.on('resize', repositionSubAgentWindows);

  if (IS_DEV) openDevToolsWindow();

  // Reset drag if renderer reloads or crashes
  win.webContents.on('did-finish-load', () => {
    wm.emit('drag-stop', 'main');
  });

  win.webContents.on('devtools-closed', () => {
    wm.unregister('devtools');
    if (devtoolsWin && !devtoolsWin.isDestroyed()) devtoolsWin.destroy();
    devtoolsWin = null;
    devToolsOpen = false;
    refreshDockMenu();
  });
  win.webContents.on('devtools-opened', () => {
    devToolsOpen = true;
    refreshDockMenu();
  });

  // Clean up sub-agent windows when main window closes
  win.on('closed', () => {
    wm.unregister('main');
    wm.unregister('tooltip');
    for (const subWin of subAgentWindows.values()) {
      if (!subWin.isDestroyed()) subWin.destroy();
    }
    subAgentWindows.clear();
    if (tooltipWin && !tooltipWin.isDestroyed()) tooltipWin.destroy();
    tooltipWin = null;
  });

  // Re-send peon-config on every load, not just the first — a DevTools
  // reload (Cmd+R) re-runs renderer/app.mjs from scratch with no sprite and
  // no pack config of its own; without this, the renderer is stuck on the
  // #loading spinner forever (initScene() only runs from the onConfig
  // handler). startPolling() also now runs on every load (it resets
  // session state itself — see its definition) so a reload never shows
  // stale/duplicate dots left over from before it, matching what a full
  // app restart already does. Only the --spawn-test dummies stay gated to
  // the first load — respawning them on every reload would be noisy.
  let spawnTestDone = false;
  win.webContents.on('did-finish-load', () => {
    win.webContents.send('peon-config', {
      subAgent: false,
      scale,
      animations: toIpcAnimations(resolvedPack.categories),
      assets: toIpcAssets(resolvedPack.assets, borderEnabled),
      dotColors: resolvedPack.dotColors,
      cornerRadius: cfgMgr.getAppConfig().cornerRadius,
    });
    startPolling();

    // Dev-only: spawn dummy sub-agents for visual testing. Routed through
    // touchSubagentActivity/removeKnownSubagent (not createSubAgentWindow/
    // destroySubAgentWindow directly) so the dummies actually join
    // knownSubagents and get ranked/positioned by the real roster +
    // layout-engine path this file wires up — the same path real
    // SubagentStart/SubagentActivity/SubagentStop events use.
    if (!spawnTestDone && process.argv.includes('--spawn-test')) {
      spawnTestDone = true;
      const dummyIds = ['dummy-1', 'dummy-2', 'dummy-3'];
      for (const id of dummyIds) {
        dummySessionIds.add(id);
        touchSubagentActivity(id);
      }
      setTimeout(() => {
        for (const id of dummyIds) {
          dummySessionIds.delete(id);
          removeKnownSubagent(id);
        }
      }, 3000);
    }
  });
}

// Renderer-requested resize: only the main process can resize a real OS
// window, but variant selection (which picks the size) happens in the
// renderer, so it reports the final size (already scaled/margined/halved
// for a sub-agent, per lib/pet-size.js) here on every category transition.
ipcMain.on('resize-pet', (event, { width, height }) => {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const senderWin = BrowserWindow.fromWebContents(event.sender);
  if (!senderWin || senderWin.isDestroyed()) return;
  senderWin.setSize(w, h);
  if (senderWin === win) {
    wm.updateState('main', { width: w, height: h });
  } else {
    for (const [id, sw] of subAgentWindows) {
      if (sw === senderWin) { wm.updateState(id, { width: w, height: h }); break; }
    }
    repositionSubAgentWindows();
  }
});

// Route OS signals through Electron's quit flow so before-quit / will-quit
// handlers run and windows are destroyed cleanly.
process.on('SIGINT',  () => app.quit());
process.on('SIGTERM', () => app.quit());
process.on('SIGHUP',  () => app.quit());

app.on('before-quit', () => {
  if (heartbeatInterval) { clearInterval(heartbeatInterval); heartbeatInterval = null; }
  if (remoteInterval)    { clearInterval(remoteInterval);    remoteInterval = null; }
  if (claudeAdapter) claudeAdapter.stop();
  if (fsWatcher) fsWatcher.stop().catch(() => {});
  if (hookListener) hookListener.stop().catch(() => {});
});

// Set a baseline name before app.ready so macOS registers the process name
// before the dock activates. Overridden below with the pack's display_name.
app.setName('Peon Pet');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.whenReady().then(async () => {
    const log = initLogger(app);
    log.info('peon-pet starting', { version: app.getVersion(), argv: process.argv.slice(1) });

    const legacyCharactersDir = path.join(app.getPath('userData'), 'characters');
    const petsDir = path.join(os.homedir(), '.openpeon', 'pets');
    migrateLegacyCharacters(legacyCharactersDir, petsDir);

    const raw = cfgMgr.getRaw();
    scale = resolveScale(raw);
    if (scale === null) {
      app.exit(1);
      return;
    }
    borderEnabled = resolveBorderEnabled(raw);

    const packInfo = registerPetProtocol(raw);
    if (!packInfo) {
      app.exit(1);
      return;
    }
    app.setName(packInfo.displayName);

    // Must run before startActivityWatchers(): fsWatcher.start()'s
    // synchronous startup scan can replay an existing sub-agent .jsonl
    // file (these persist on disk indefinitely, so any user who's ever
    // run a sub-agent has one) or main-session agent_progress history
    // immediately, synchronously reaching touchSubagentActivity ->
    // effectiveSubagentCap() -> activeSubagentLayout.slots.length before
    // this function returns. activeSubagentLayout is null until
    // loadActiveSubagentLayout() runs, so calling it after
    // startActivityWatchers() would throw a TypeError partway through
    // that scan — silently (the try/catch below only logs), aborting the
    // scan before scanInterval is assigned (no further re-scans for the
    // rest of this run) and before hookListener.start() / the port-file
    // write ever execute.
    loadActiveSubagentLayout();

    try {
      await startActivityWatchers();
    } catch (err) {
      log.error('Failed to start activity watchers', { error: err.message });
    }

    createWindow();
    if (process.platform === 'darwin') {
      refreshDockMenu();
      setupDockIcon();
    }
    watchConfig();
  });
  app.on('window-all-closed', () => app.quit());
  // Fires on macOS when the app becomes active again — including after
  // Cmd+H / dock un-hide — which is the only place anything re-attempts a
  // window that the app-hidden gate suppressed at creation time (sub-agent
  // and devtools windows never get an ordinary updateState({visible:true})
  // call the way the tooltip does). See WindowManager#flushSuppressed.
  app.on('did-become-active', () => wm.flushSuppressed());
}
