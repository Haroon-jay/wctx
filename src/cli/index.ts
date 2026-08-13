#!/usr/bin/env node
import { Command } from 'commander';
import { EXIT_CODES, toWctxError } from '../shared/errors.js';
import { logger } from '../shared/logger.js';
import { configureLogging, globalOptions, type GlobalOptions } from './context.js';
import { printInit, runInit } from './commands/init.js';
import { printDoctor, runDoctor } from './commands/doctor.js';
import { printJson, println, red } from './output.js';

const VERSION = '0.1.0';

/**
 * Every command body runs through this wrapper so that failures produce a single-line human
 * message (or a JSON error document with `--json`) and a meaningful exit code, never a stack
 * trace. `WCTX_LOG_LEVEL=debug` surfaces the stack.
 */
function run(program: Command, action: (global: GlobalOptions) => void): () => void {
  return () => {
    const global = globalOptions(program.opts());
    configureLogging(global);
    try {
      action(global);
    } catch (error) {
      const wctxError = toWctxError(error);
      if (global.json) {
        printJson(wctxError.toJSON());
      } else {
        println(`${red('error')} ${wctxError.message}`);
        if (wctxError.hint !== undefined) println(`      ${wctxError.hint}`);
      }
      logger.debug('command failed', {
        code: wctxError.code,
        stack: wctxError.stack ?? 'no stack',
      });
      process.exitCode = wctxError.exitCode ?? EXIT_CODES.INTERNAL;
    }
  };
}

export function buildProgram(): Command {
  const program = new Command();

  program
    .name('wctx')
    .description(
      'Workspace Evidence — cross-repository session context for coding agents.\n' +
        'Local-first: nothing leaves this machine.',
    )
    .version(VERSION, '-v, --version')
    .option('--data-dir <path>', 'override the data directory (default $WORKSPACE_EVIDENCE_HOME)')
    .option('--json', 'machine-readable output on stdout; diagnostics go to stderr', false)
    .option('--log-level <level>', 'debug | info | warn | error | silent')
    .showHelpAfterError();

  program
    .command('init')
    .description('create the data directory, database, and configuration')
    .action(
      run(program, (global) => {
        printInit(runInit(global), global);
      }),
    );

  program
    .command('doctor')
    .description('check the installation, database, git, and adapters')
    .action(
      run(program, (global) => {
        const report = runDoctor(global);
        printDoctor(report, global);
        if (!report.healthy) process.exitCode = 1;
      }),
    );

  return program;
}

const isDirectRun = (): boolean => {
  const entry = process.argv[1] ?? '';
  return /cli[\\/]index\.(ts|js)$/.test(entry) || entry.endsWith('wctx');
};

if (isDirectRun()) {
  buildProgram().parse(process.argv);
}
