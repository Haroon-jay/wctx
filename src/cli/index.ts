#!/usr/bin/env node
import { Command } from 'commander';
import { createExec } from './runtime.js';
import { printInit, runInit } from './commands/init.js';
import { printDoctor, runDoctor } from './commands/doctor.js';
import { registerWorkspaceCommands } from './commands/workspace.js';
import { registerRepoCommands } from './commands/repo.js';
import { registerRelationCommands } from './commands/relation.js';
import { registerSessionCommands } from './commands/sessions.js';
import { registerEvidenceCommands } from './commands/evidence.js';
import { registerSearchCommand } from './commands/search.js';
import { registerRuntimeCommands } from './commands/runtime.js';
import { registerCaptureCommand } from './commands/capture.js';
import { registerInstructionsCommand } from './commands/instructions.js';

const VERSION = '0.1.0';

export function buildProgram(): Command {
  const program = new Command();

  program
    .name('wctx')
    .description(
      'wctx — cross-repository session context for coding agents.\n' +
        'Local-first: nothing leaves this machine.',
    )
    .version(VERSION, '-v, --version')
    .option('--data-dir <path>', 'override the data directory (default $WCTX_HOME)')
    .option('--json', 'machine-readable output on stdout; diagnostics go to stderr', false)
    .option('--log-level <level>', 'debug | info | warn | error | silent')
    .showHelpAfterError();

  const exec = createExec(program);

  program
    .command('init')
    .description('create the data directory, database, and configuration')
    .action(() => {
      exec((global) => {
        printInit(runInit(global), global);
      });
    });

  program
    .command('doctor')
    .description('check the installation, database, git, and session adapters')
    .action(() => {
      exec((global) => {
        const report = runDoctor(global);
        printDoctor(report, global);
        if (!report.healthy) process.exitCode = 1;
      });
    });

  registerWorkspaceCommands(program, exec);
  registerRepoCommands(program, exec);
  registerRelationCommands(program, exec);
  registerSessionCommands(program, exec);
  // Registered after sessions: `sessions finalize` attaches to the sessions command group.
  registerEvidenceCommands(program, exec);
  registerSearchCommand(program, exec);
  registerRuntimeCommands(program, exec);
  registerCaptureCommand(program, exec);
  registerInstructionsCommand(program, exec);

  return program;
}

const isDirectRun = (): boolean => {
  const entry = process.argv[1] ?? '';
  return /cli[\\/]index\.(ts|js)$/.test(entry) || entry.endsWith('wctx');
};

if (isDirectRun()) {
  buildProgram().parse(process.argv);
}
