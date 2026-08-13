import { existsSync } from 'node:fs';
import { openContext } from '../../db/connection.js';
import { defaultConfig, isInitialized, loadConfig, paths, saveConfig } from '../../config/index.js';
import { schemaVersion } from '../../db/migrate.js';
import { bold, cyan, dim, heading, keyValues, printJson, println } from '../output.js';
import type { GlobalOptions } from '../context.js';

export interface InitResult {
  home: string;
  database: string;
  schemaVersion: number;
  configFile: string;
  createdDatabase: boolean;
}

export function runInit(global: GlobalOptions): InitResult {
  const p = paths(global.dataDir);
  const existedBefore = isInitialized(p);

  const context = openContext({ dataDir: global.dataDir, create: true });
  try {
    // Write config.json only when absent so a hand-tuned ranking config survives re-init;
    // otherwise re-validate and normalize it, filling in keys added by newer versions.
    saveConfig(p, existsSync(p.configFile) ? loadConfig(p) : defaultConfig());
    return {
      home: p.home,
      database: p.db,
      schemaVersion: schemaVersion(context.db),
      configFile: p.configFile,
      createdDatabase: !existedBefore,
    };
  } finally {
    context.close();
  }
}

export function printInit(result: InitResult, options: { json: boolean }): void {
  if (options.json) {
    printJson(result);
    return;
  }
  heading(
    result.createdDatabase ? 'Initialized Workspace Evidence' : 'Workspace Evidence is ready',
  );
  keyValues([
    ['data directory', result.home],
    ['database', result.database],
    ['schema version', String(result.schemaVersion)],
    ['config', result.configFile],
  ]);
  println();
  println(bold('Next steps'));
  println(`  1. ${cyan('wctx workspace create my-platform')}   ${dim('# group related repos')}`);
  println(`  2. ${cyan('wctx repo add . --workspace my-platform')}`);
  println(`  3. ${cyan('wctx relation add repo-a repo-b --type uses')}`);
  println(`  4. ${cyan('wctx sessions discover')}              ${dim('# find agent sessions')}`);
  println(`  5. ${cyan('wctx doctor')}                          ${dim('# verify the install')}`);
  println();
  println(dim('  Nothing leaves this machine. See `wctx doctor` for MCP setup hints.'));
}
