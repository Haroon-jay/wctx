import { createLogger, setLogger, type LogLevel } from '../shared/logger.js';

export interface GlobalOptions {
  dataDir?: string;
  json: boolean;
  logLevel?: LogLevel;
}

/**
 * Reads global flags off the root command. Commander stores them on the root, not on
 * subcommands, so subcommand handlers ask for them here instead of re-declaring options.
 */
export function globalOptions(raw: Record<string, unknown>): GlobalOptions {
  const options: GlobalOptions = { json: raw.json === true };
  if (typeof raw.dataDir === 'string') options.dataDir = raw.dataDir;
  if (typeof raw.logLevel === 'string') options.logLevel = raw.logLevel as LogLevel;
  return options;
}

/**
 * Configures logging for a CLI invocation. With `--json`, diagnostics become JSON lines on
 * stderr so stdout stays a single parseable document.
 */
export function configureLogging(options: GlobalOptions): void {
  const level: LogLevel =
    options.logLevel ??
    (process.env.WCTX_LOG_LEVEL as LogLevel | undefined) ??
    (options.json ? 'warn' : 'info');
  setLogger(createLogger({ level, format: options.json ? 'json' : undefined }));
}
