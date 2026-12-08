'use strict';

const fs = require('fs');
const path = require('path');
const { ConfigManager } = require('../config-manager');
const { getBundledSubagentLayoutsDir, getCustomSubagentLayoutsDir } = require('../paths');
const { loadLayoutFromDir } = require('../subagent-layout-file');
const cfgMgr = new ConfigManager();

function listBundledSubagentLayoutNames() {
  const assetsDir = getBundledSubagentLayoutsDir();
  try {
    return fs.readdirSync(assetsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name.slice(0, -'.json'.length))
      .sort();
  } catch {
    return [];
  }
}

function listCustomSubagentLayoutNames() {
  const layoutsDir = getCustomSubagentLayoutsDir();
  try {
    return fs.readdirSync(layoutsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name.slice(0, -'.json'.length))
      .sort();
  } catch {
    return [];
  }
}

function registerSubagentLayoutCommand(program) {
  const cmd = program.command('subagent-layout').description('Manage sub-agent window layouts');

  cmd
    .command('list')
    .description('List available sub-agent layouts')
    .action(() => {
      const active = cfgMgr.getAppConfig().subAgentLayout;
      const bundled = listBundledSubagentLayoutNames();
      const custom = listCustomSubagentLayoutNames();

      if (bundled.length) {
        console.log('Bundled:');
        for (const name of bundled) {
          console.log(`  ${name === active ? '* ' : '  '}${name}`);
        }
      }
      if (custom.length) {
        console.log('Custom (~/.openpeon/subagent-layouts):');
        for (const name of custom) {
          console.log(`  ${name === active ? '* ' : '  '}${name}`);
        }
      }
      if (!bundled.length && !custom.length) {
        console.log('No sub-agent layouts found.');
      }
    });

  cmd
    .command('use <name>')
    .description('Set the active sub-agent layout')
    .action((name) => {
      const customDir = getCustomSubagentLayoutsDir();
      const bundledDir = getBundledSubagentLayoutsDir();

      let resolved = false;
      for (const dir of [customDir, bundledDir]) {
        try {
          if (loadLayoutFromDir(dir, name)) {
            resolved = true;
            break;
          }
        } catch (err) {
          process.stderr.write(`[peon-pet] Invalid sub-agent layout at ${path.join(dir, name + '.json')}: ${err.message}\n`);
        }
      }

      if (!resolved) {
        const available = listBundledSubagentLayoutNames().join(', ');
        process.stderr.write(`[peon-pet] Unknown sub-agent layout "${name}". Available bundled layouts: ${available}\n`);
        process.exit(1);
      }

      cfgMgr.saveAppConfig({ subAgentLayout: name });
      console.log(`Active sub-agent layout set to "${name}".`);
    });
}

module.exports = { registerSubagentLayoutCommand, listBundledSubagentLayoutNames, listCustomSubagentLayoutNames };
