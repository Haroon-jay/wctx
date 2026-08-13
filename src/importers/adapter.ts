import type { NormalizedSession } from '../sessions/schema.js';

/**
 * Session adapter contract.
 *
 * Two capabilities, deliberately separate:
 * - `discover()` finds sessions the user already has, without importing them. It must be cheap and
 *   read-only, because `wctx sessions discover` runs it across every adapter.
 * - `load()` produces a fully normalized session for one discovered id or path.
 *
 * An adapter must never write to a database table. It returns a NormalizedSession and nothing else,
 * which is what keeps the vendor-format knowledge in exactly one file per source.
 */
export interface SessionAdapter {
  readonly id: AdapterId;
  readonly displayName: string;

  /** Whether this adapter can run here (binary present, directory exists, …). */
  availability(): AdapterAvailability;

  /** Sessions this adapter can see. `cwd` optionally scopes discovery to one project. */
  discover(options?: DiscoverOptions): DiscoveredSession[];

  /** Loads and normalizes one session, by adapter-specific reference (id or file path). */
  load(reference: string, options?: LoadOptions): NormalizedSession;

  /** True when `reference` looks like something this adapter handles. Used for auto-detection. */
  canHandle(reference: string): boolean;
}

export const ADAPTER_IDS = ['generic-jsonl', 'claude-code', 'xirp'] as const;
export type AdapterId = (typeof ADAPTER_IDS)[number];

export interface AdapterAvailability {
  available: boolean;
  /** One-line status shown by `wctx doctor`. */
  detail: string;
  hint?: string;
  /** Version or schema information, when the adapter can determine it. */
  version?: string;
}

export interface DiscoverOptions {
  /** Restrict discovery to sessions whose working directory is inside this path. */
  cwd?: string;
  limit?: number;
}

export interface DiscoveredSession {
  adapter: AdapterId;
  /** The reference to pass back to `load()`. */
  reference: string;
  /** Stable id from the source, when it has one. */
  externalId?: string;
  title?: string;
  cwd?: string;
  agent?: string;
  model?: string;
  startedAt?: string;
  endedAt?: string;
  messageCount?: number;
  /**
   * Path to the underlying harness transcript, when this adapter orchestrates another agent.
   * Xirp sets it, which lets a listing collapse the same session appearing under two adapters.
   */
  harnessTranscript?: string;
  /** Whether this session is already in our database (filled in by the CLI, not the adapter). */
  imported?: boolean;
}

export interface LoadOptions {
  /** Absolute path to treat as the session's repository, overriding what the source reports. */
  repositoryPath?: string;
}

/** Raised when a source's schema is not the version this adapter was written against. */
export class AdapterSchemaMismatch extends Error {
  constructor(
    readonly adapter: AdapterId,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(
      `${adapter} adapter expects schema ${expected} but found ${actual}. ` +
        'Refusing to guess at the format; please file an issue with the version you are running.',
    );
    this.name = 'AdapterSchemaMismatch';
  }
}
