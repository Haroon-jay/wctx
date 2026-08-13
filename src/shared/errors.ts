/**
 * Error taxonomy. Each error carries a stable `code` and a process exit code so the CLI can
 * report useful exit statuses and the MCP layer can turn failures into tool results instead of
 * crashing the server.
 */

export type ErrorCode =
  | 'NOT_FOUND'
  | 'DUPLICATE'
  | 'INVALID_INPUT'
  | 'NOT_INITIALIZED'
  | 'AMBIGUOUS'
  | 'ADAPTER_UNAVAILABLE'
  | 'ADAPTER_SCHEMA_MISMATCH'
  | 'GIT_UNAVAILABLE'
  | 'IO'
  | 'INTERNAL';

/** Exit codes are stable: scripts and the demo depend on them. */
export const EXIT_CODES: Record<ErrorCode, number> = {
  INVALID_INPUT: 2,
  NOT_FOUND: 3,
  DUPLICATE: 4,
  NOT_INITIALIZED: 5,
  AMBIGUOUS: 6,
  ADAPTER_UNAVAILABLE: 7,
  ADAPTER_SCHEMA_MISMATCH: 8,
  GIT_UNAVAILABLE: 9,
  IO: 10,
  INTERNAL: 1,
};

export class WctxError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
  /** Actionable next step shown to the user. */
  readonly hint?: string;

  constructor(
    code: ErrorCode,
    message: string,
    options: { hint?: string; details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'WctxError';
    this.code = code;
    if (options.hint !== undefined) this.hint = options.hint;
    if (options.details !== undefined) this.details = options.details;
  }

  get exitCode(): number {
    return EXIT_CODES[this.code];
  }

  toJSON(): Record<string, unknown> {
    return { error: { code: this.code, message: this.message, hint: this.hint, ...this.details } };
  }
}

export const notFound = (what: string, id: string, hint?: string): WctxError =>
  new WctxError('NOT_FOUND', `${what} not found: ${id}`, hint === undefined ? {} : { hint });

export const invalid = (message: string, hint?: string): WctxError =>
  new WctxError('INVALID_INPUT', message, hint === undefined ? {} : { hint });

export const duplicate = (message: string, hint?: string): WctxError =>
  new WctxError('DUPLICATE', message, hint === undefined ? {} : { hint });

export function isWctxError(error: unknown): error is WctxError {
  return error instanceof WctxError;
}

/** Normalizes anything thrown into a WctxError so top-level handlers stay simple. */
export function toWctxError(error: unknown): WctxError {
  if (isWctxError(error)) return error;
  if (error instanceof Error) {
    return new WctxError('INTERNAL', error.message, { cause: error });
  }
  return new WctxError('INTERNAL', String(error));
}
