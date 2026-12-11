'use strict';

const os = require('os');
const path = require('path');
const { installHooks, uninstallHooks, DEFAULT_HOOK_COMMAND } = require('../hook-installer');

// Chosen as a new file over extending lib/cli/settings.js: settings.js is
// a flat set of get/set knobs over peon-pet's own config (ConfigManager).
// This command writes into a different file entirely — Claude Code's own
// ~/.claude/settings.json — and follows the same "named command group with
// sub-commands" shape as lib/cli/packs.js and lib/cli/subagent-layout.js,
// which this matches better than settings.js's flat style. It also avoids
// a name collision with lib/cli/service.js's top-level `install`/
// `uninstall` commands (the macOS LaunchAgent), which "hooks install"/
// "hooks uninstall" sidesteps.
const CLAUDE_SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json');

function registerHooksCommands(program) {
  const cmd = program.command('hooks').description("Manage peon-pet's Claude Code hook registrations");

  cmd
    .command('install')
    .description('Add peon-pet\'s hook entries to ~/.claude/settings.json')
    .action(() => {
      try {
        installHooks(CLAUDE_SETTINGS_PATH, { hookCommand: DEFAULT_HOOK_COMMAND });
      } catch (err) {
        console.error(`peon-pet: could not install hooks: ${err.message}`);
        process.exitCode = 1;
        return;
      }
      console.log(`peon-pet hooks installed into ${CLAUDE_SETTINGS_PATH}`);
    });

  cmd
    .command('uninstall')
    .description('Remove peon-pet\'s hook entries from ~/.claude/settings.json')
    .action(() => {
      try {
        uninstallHooks(CLAUDE_SETTINGS_PATH, { hookCommand: DEFAULT_HOOK_COMMAND });
      } catch (err) {
        console.error(`peon-pet: could not remove hooks: ${err.message}`);
        process.exitCode = 1;
        return;
      }
      console.log(`peon-pet hooks removed from ${CLAUDE_SETTINGS_PATH}`);
    });
}

module.exports = { registerHooksCommands, CLAUDE_SETTINGS_PATH };
