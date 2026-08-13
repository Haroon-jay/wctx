import type { Command } from 'commander';
import { EXIT_CODES, toWctxError } from '../shared/errors.js';
import { logger } from '../shared/logger.js';
import { openContext, type Context } from '../db/connection.js';
import { configureLogging, globalOptions, type GlobalOptions } from './context.js';
import { printJson, println, red } from './output.js';

/** Runs a command body with global options resolved, uniform error reporting, and exit codes. */
export type Exec = (action: (global: GlobalOptions) => void | Promise<void>) => void;

const isPromise = (value: unknown): value is Promise<unknown> =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { then?: unknown }).then === 'function';

/**
 * Builds the `exec` helper bound to the root command.
 *
 * Command bodies never handle their own errors: anything thrown becomes a one-line message (or a
 * JSON error document under `--json`) plus a meaningful exit code. Stack traces appear only at
 * `--log-level debug`, because a stack trace is noise for a CLI user and unparseable for a script.
 *
 * Async bodies are supported because the evidence extractors and the MCP layer are async; a
 * rejected promise is reported through the same path as a synchronous throw.
 */
export function createExec(program: Command): Exec {
  return (action) => {
    const global = globalOptions(program.opts());
    configureLogging(global);

    const report = (error: unknown): void => {
      const wctxError = toWctxError(error);
      if (global.json) {
        printJson(wctxError.toJSON());
      } else {
        println(`${red('error')} ${wctxError.message}`);
        if (wctxError.hint !== undefined) println(`      ${wctxError.hint}`);
      }
      logger.debug('command failed', { code: wctxError.code, stack: wctxError.stack ?? '' });
      process.exitCode = wctxError.exitCode ?? EXIT_CODES.INTERNAL;
    };

    try {
      const result = action(global);
      if (isPromise(result)) void result.catch(report);
    } catch (error) {
      report(error);
    }
  };
}

/**
 * Opens the database for the duration of `fn`, always closing it.
 *
 * When `fn` returns a promise, closing is deferred until it settles. Getting this wrong is subtle
 * and fatal: the synchronous `finally` closes the connection while an async body is still
 * suspended, and the next statement fails with "database connection is not open".
 */
export function withContext<T>(global: GlobalOptions, fn: (context: Context) => T): T {
  const context = openContext({ dataDir: global.dataDir });
  let deferred = false;
  try {
    const result = fn(context);
    if (isPromise(result)) {
      deferred = true;
      return result.finally(() => {
        context.close();
      }) as T;
    }
    return result;
  } finally {
    if (!deferred) context.close();
  }
}
