'use strict';

const { ConfigManager } = require('../config-manager');
const { loadManifestFromDir } = require('../ceap-manifest');
const { resolvePackDir } = require('./status');
const cfgMgr = new ConfigManager();

// Parameterized on `app` (not reading cfgMgr itself), same reasoning as
// status.js's resolvePackDir — testable without a real config file.
// Reuses resolvePackDir rather than re-deriving custom-vs-bundled
// precedence a third time (main.js's reloadPack and packs.js's `packs
// use` each already have their own copy of this lookup).
function packHasBorderAsset(app) {
  const dir = resolvePackDir(app);
  if (dir === '(not resolved)') return false;
  try {
    const manifest = loadManifestFromDir(dir);
    return !!(manifest && manifest.assets && manifest.assets.borders);
  } catch {
    return false;
  }
}

const CORNER_ALIASES = {
  bl: 'bottom-left',
  br: 'bottom-right',
  tl: 'top-left',
  tr: 'top-right',
  'bottom-left': 'bottom-left',
  'bottom-right': 'bottom-right',
  'top-left': 'top-left',
  'top-right': 'top-right',
};

function registerSettingsCommands(program) {
  program
    .command('scale [value]')
    .description('Get or set the display scale multiplier (positive number)')
    .action((value) => {
      if (value === undefined) {
        const app = cfgMgr.getAppConfig();
        console.log(app.scale !== undefined ? String(app.scale) : '1 (default)');
        return;
      }
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) {
        process.stderr.write(`[peon-pet] Invalid scale "${value}" — must be a positive number.\n`);
        process.exit(1);
      }
      cfgMgr.saveAppConfig({ scale: n });
      console.log(`Scale set to ${n}.`);
    });

  program
    .command('border [on|off]')
    .description('Get or set border display (on/off)')
    .action((value) => {
      const app = cfgMgr.getAppConfig();
      if (value === undefined) {
        console.log(app.border ? 'on' : 'off');
        return;
      }
      if (value !== 'on' && value !== 'off') {
        process.stderr.write(`[peon-pet] Invalid value "${value}" — must be "on" or "off".\n`);
        process.exit(1);
      }
      cfgMgr.saveAppConfig({ border: value === 'on' });
      console.log(`Border set to ${value}.`);
      if (!packHasBorderAsset(app)) {
        console.log(`Note: pack "${app.pet}" has no border asset — this setting has no visible effect.`);
      }
    });

  program
    .command('corner [position]')
    .description('Get or set the screen corner (bl, br, tl, tr or full names)')
    .action((value) => {
      if (value === undefined) {
        const raw = cfgMgr.getRaw();
        console.log(raw.corner || 'bottom-left (default)');
        return;
      }
      const normalized = CORNER_ALIASES[value];
      if (!normalized) {
        process.stderr.write(
          `[peon-pet] Invalid corner "${value}" — use bl, br, tl, tr (or bottom-left, bottom-right, top-left, top-right).\n`
        );
        process.exit(1);
      }
      cfgMgr.saveAppConfig({ corner: normalized });
      console.log(`Corner set to ${normalized}.`);
    });

  program
    .command('corner-radius [pixels]')
    .description('Get or set the window corner radius in display pixels (0 = square)')
    .action((value) => {
      if (value === undefined) {
        const raw = cfgMgr.getRaw();
        console.log(raw.cornerRadius !== undefined ? String(raw.cornerRadius) : '0 (default)');
        return;
      }
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        process.stderr.write(`[peon-pet] Invalid corner-radius "${value}" — must be a non-negative number.\n`);
        process.exit(1);
      }
      cfgMgr.saveAppConfig({ cornerRadius: n });
      console.log(`Corner radius set to ${n}px.`);
    });

  program
    .command('subagent-scale [value]')
    .description('Get or set the sub-agent window scale (independent of the main scale)')
    .action((value) => {
      if (value === undefined) {
        console.log(String(cfgMgr.getAppConfig().subAgentWindowScale));
        return;
      }
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) {
        process.stderr.write(`[peon-pet] Invalid subagent-scale "${value}" — must be a positive number.\n`);
        process.exit(1);
      }
      cfgMgr.saveAppConfig({ subAgentWindowScale: n });
      console.log(`Sub-agent scale set to ${n}.`);
    });

  program
    .command('subagent-limit [value]')
    .description('Get or set the max number of visible sub-agents (0 disables them; unset = layout’s own slot count)')
    .action((value) => {
      if (value === undefined) {
        const lim = cfgMgr.getAppConfig().subAgentLimit;
        console.log(lim === null ? 'unlimited' : String(lim));
        return;
      }
      if (value === 'unlimited') {
        cfgMgr.saveAppConfig({ subAgentLimit: null });
        console.log('Sub-agent limit set to unlimited.');
        return;
      }
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) {
        process.stderr.write(`[peon-pet] Invalid subagent-limit "${value}" — must be a non-negative integer or "unlimited".\n`);
        process.exit(1);
      }
      cfgMgr.saveAppConfig({ subAgentLimit: n });
      console.log(`Sub-agent limit set to ${n}.`);
    });

  program
    .command('hot-seconds [value]')
    .description('Get or set how many seconds a session stays "hot" (positive integer)')
    .action((value) => {
      if (value === undefined) {
        const raw = cfgMgr.getRaw();
        console.log(raw.hotSeconds !== undefined ? String(raw.hotSeconds) : '30 (default)');
        return;
      }
      const n = Number(value);
      if (!Number.isInteger(n) || n <= 0) {
        process.stderr.write(`[peon-pet] Invalid hot-seconds "${value}" — must be a positive integer.\n`);
        process.exit(1);
      }
      cfgMgr.saveAppConfig({ hotSeconds: n });
      console.log(`Hot seconds set to ${n}.`);
    });

  program
    .command('warm-seconds [value]')
    .description('Get or set how many seconds a session stays "warm" after going hot (positive integer)')
    .action((value) => {
      if (value === undefined) {
        const raw = cfgMgr.getRaw();
        console.log(raw.warmSeconds !== undefined ? String(raw.warmSeconds) : '120 (default)');
        return;
      }
      const n = Number(value);
      if (!Number.isInteger(n) || n <= 0) {
        process.stderr.write(`[peon-pet] Invalid warm-seconds "${value}" — must be a positive integer.\n`);
        process.exit(1);
      }
      cfgMgr.saveAppConfig({ warmSeconds: n });
      console.log(`Warm seconds set to ${n}.`);
    });

  program
    .command('cold-seconds [value]')
    .description('Get or set how many seconds a session stays "cold" before being pruned (positive integer)')
    .action((value) => {
      if (value === undefined) {
        const raw = cfgMgr.getRaw();
        console.log(raw.coldSeconds !== undefined ? String(raw.coldSeconds) : '120 (default)');
        return;
      }
      const n = Number(value);
      if (!Number.isInteger(n) || n <= 0) {
        process.stderr.write(`[peon-pet] Invalid cold-seconds "${value}" — must be a positive integer.\n`);
        process.exit(1);
      }
      cfgMgr.saveAppConfig({ coldSeconds: n });
      console.log(`Cold seconds set to ${n}.`);
    });

  program
    .command('remote [url]')
    .description('Get or set the peon-ping remote URL')
    .action((value) => {
      if (value === undefined) {
        const raw = cfgMgr.getRaw();
        console.log(raw.remoteUrl || 'http://127.0.0.1:19998 (default)');
        return;
      }
      cfgMgr.saveAppConfig({ remoteUrl: value });
      console.log(`Remote URL set to ${value}.`);
    });
}

module.exports = { registerSettingsCommands, packHasBorderAsset };
