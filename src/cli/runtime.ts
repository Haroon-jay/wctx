import type { Command } from 'commander';
import { EXIT_CODES, toWctxError } from '../shared/errors.js';
import { logger } from '../shared/logger.js';
import { openContext, type Context } from '../db/connection.js';
import { configureLogging, globalOptions, type GlobalOptions } from './context.js';
import { printJson, println, red } from './output.js';

/** Runs a command body with global options resolved, uniform error reporting, and exit codes. */
export type Exec = (action: (global: GlobalOptions) => void) => void;

/**
 * Builds the `exec` helper bound to the root command.
 *
 * Command bodies never handle their own errors: anything thrown becomes a one-line message (or a
 * JSON error document under `--json`) plus a meaningful exit code. Stack traces appear only at
 * `--log-level debug`, because a stack trace is noise for a CLI user and unparseable for a script.
 */
export function createExec(program: Command): Exec {
  return (action) => {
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
      logger.debug('command failed', { code: wctxError.code, stack: wctxError.stack ?? '' });
      process.exitCode = wctxError.exitCode ?? EXIT_CODES.INTERNAL;
    }
  };
}

/** Opens the database for the duration of `fn`, always closing it. */
export function withContext<T>(global: GlobalOptions, fn: (context: Context) => T): T {
  const context = openContext({ dataDir: global.dataDir });
  try {
    return fn(context);
  } finally {
    context.close();
  }
}
