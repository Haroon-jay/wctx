/**
 * Small structured logger.
 *
 * Writes to **stderr only**, always. That is not a style preference: `wctx mcp` speaks the MCP
 * protocol over stdout, and `--json` output must stay machine-parseable, so a single stray write
 * to stdout would corrupt both. Keeping the logger physically incapable of touching stdout is
 * cheaper than remembering not to.
 *
 * Pino was suggested by the requirements; a ~60-line logger avoids a dependency (and pino's worker-based
 * transports) while giving us exact control over the stream. See DECISIONS.md.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** `json` for machine consumption, `pretty` for humans. Defaults to pretty on a TTY. */
  format?: 'json' | 'pretty';
  bindings?: Record<string, unknown>;
}

function envLevel(): LogLevel {
  const raw = process.env.WCTX_LOG_LEVEL?.toLowerCase();
  if (raw && raw in LEVEL_ORDER) return raw as LogLevel;
  return 'warn';
}

const PREFIX: Record<Exclude<LogLevel, 'silent'>, string> = {
  debug: 'debug',
  info: 'info ',
  warn: 'warn ',
  error: 'error',
};

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? envLevel();
  const format = options.format ?? (process.stderr.isTTY ? 'pretty' : 'json');
  const bindings = options.bindings ?? {};
  const threshold = LEVEL_ORDER[level];

  const write = (
    logLevel: Exclude<LogLevel, 'silent'>,
    message: string,
    fields?: Record<string, unknown>,
  ): void => {
    if (LEVEL_ORDER[logLevel] < threshold) return;
    const merged = { ...bindings, ...fields };
    if (format === 'json') {
      process.stderr.write(
        `${JSON.stringify({ level: logLevel, time: new Date().toISOString(), msg: message, ...merged })}\n`,
      );
      return;
    }
    const suffix = Object.keys(merged).length
      ? ` ${Object.entries(merged)
          .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
          .join(' ')}`
      : '';
    process.stderr.write(`${PREFIX[logLevel]} ${message}${suffix}\n`);
  };

  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (extra) =>
      createLogger({ level, format, bindings: { ...bindings, ...extra } }),
  };
}

/** Default logger. Replaceable via `setLogger` so `wctx mcp` can pin JSON output. */
let current: Logger = createLogger();

export const logger: Logger = {
  debug: (m, f) => current.debug(m, f),
  info: (m, f) => current.info(m, f),
  warn: (m, f) => current.warn(m, f),
  error: (m, f) => current.error(m, f),
  child: (b) => current.child(b),
};

export function setLogger(next: Logger): void {
  current = next;
}
