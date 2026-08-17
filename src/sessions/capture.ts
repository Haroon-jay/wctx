import type { Config, Paths } from '../config/index.js';
import type { Db } from '../db/connection.js';
import { detectAdapter, getAdapter } from '../importers/registry.js';
import type { AdapterId } from '../importers/adapter.js';
import { finalizeSession, type FinalizeResult } from '../evidence/store.js';
import { getSession, importSession, type StoredSession } from './store.js';
import { isWctxError, notFound, WctxError } from '../shared/errors.js';
import { logger } from '../shared/logger.js';

/**
 * One-step capture: make sure a session is stored, then record what it learned.
 *
 * This exists because the two-step version was the sharpest usability problem in the tool. Recording
 * a finding required knowing the *internal* session id, which only exists after an import — so an
 * agent that wanted to write down what it had just learned had to be told to run an import first,
 * and a human had to copy an id between two commands. The friction landed exactly where the value
 * is: at the end of a session, when the useful knowledge exists and nobody wants extra ceremony.
 *
 * `capture` takes whatever id the caller already has — a Xirp session id, a transcript path, or an
 * internal id — and does the rest.
 */

export interface CaptureOptions {
  /**
   * What to capture: an adapter reference (Xirp session id, transcript path) or an already-imported
   * session id. Defaults to the ambient session, when one can be detected.
   */
  reference?: string;
  adapter?: AdapterId;
  paths: Paths;
  config: Config;
  workspace?: string;
  repository?: string;
  storeTranscript?: boolean;
  /** The evidence payload, minus the session id, which capture resolves. */
  evidence: {
    summary: string;
    findings?: unknown[];
    decisions?: unknown[];
    unresolvedQuestions?: unknown[];
    constraints?: unknown[];
    markProcessed?: boolean;
  };
  extractor?: string;
}

export interface CaptureResult extends FinalizeResult {
  session: StoredSession;
  /** True when this call imported the session rather than reusing an existing one. */
  imported: boolean;
  reference: string;
}

/**
 * The session id of the process we are running inside, if the harness advertises one.
 *
 * Xirp sets `CHIRP_SESSION_ID` for every session process, and an MCP server launched by that agent
 * inherits it — which lets `capture` work with no arguments at all. Treated as best-effort: absence
 * is normal and simply means the caller must name a reference.
 */
export function ambientSessionReference(): string | undefined {
  // WCTX_SESSION_ID is our own explicit override and therefore wins: a user who sets it means it,
  // even inside a harness that advertises its own id.
  const candidates = [process.env.WCTX_SESSION_ID, process.env.CHIRP_SESSION_ID];
  return candidates.find((value) => value !== undefined && value.trim() !== '');
}

/** Resolves a reference to a stored session, importing it if necessary. */
export function resolveOrImportSession(
  db: Db,
  reference: string,
  options: Pick<
    CaptureOptions,
    'adapter' | 'paths' | 'config' | 'workspace' | 'repository' | 'storeTranscript'
  >,
): { session: StoredSession; imported: boolean } {
  // Already stored? Reuse it. `getSession` accepts an internal id or a source-native external id, so
  // a caller passing its Xirp session id twice does not create a second copy.
  const existing = getSession(db, reference);
  if (existing !== undefined) return { session: existing, imported: false };

  // An internal id that does not resolve is a typo or a deleted session, not something to hand to
  // an adapter — "could not determine an adapter for ses_nope" would be a confusing way to say so.
  // The `ses_` prefix is ours, so claim it regardless of what follows — a typo in an internal id
  // is still an internal id.
  if (/^ses_/i.test(reference)) {
    throw notFound('Session', reference, 'List sessions with `wctx sessions list`.');
  }

  const adapter =
    options.adapter === undefined
      ? detectAdapter(reference, options.config)
      : getAdapter(options.adapter, options.config);

  const availability = adapter.availability();
  if (!availability.available) {
    throw new WctxError(
      'ADAPTER_UNAVAILABLE',
      `Cannot capture via ${adapter.id}: ${availability.detail}`,
      availability.hint === undefined ? {} : { hint: availability.hint },
    );
  }

  logger.info('capture: importing session', { adapter: adapter.id, reference });
  try {
    const result = importSession(db, adapter.load(reference), {
      paths: options.paths,
      config: options.config,
      ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
      ...(options.repository === undefined ? {} : { repository: options.repository }),
      ...(options.storeTranscript === undefined
        ? {}
        : { storeTranscript: options.storeTranscript }),
    });
    return { session: result.session, imported: true };
  } catch (error) {
    // The same content may already be stored under a different reference — a transcript path whose
    // session was imported by id, for instance. Capture's contract is "ensure this session is
    // stored", so an existing copy satisfies it; only `sessions import` treats that as an error.
    if (isWctxError(error) && error.code === 'DUPLICATE') {
      const existingId = error.details?.existingSessionId;
      const alreadyStored = typeof existingId === 'string' ? getSession(db, existingId) : undefined;
      if (alreadyStored !== undefined) {
        logger.info('capture: reusing an already-stored session', { session: alreadyStored.id });
        return { session: alreadyStored, imported: false };
      }
    }
    throw error;
  }
}

export function captureSession(db: Db, options: CaptureOptions): CaptureResult {
  const reference = options.reference ?? ambientSessionReference();
  if (reference === undefined) {
    throw new WctxError('INVALID_INPUT', 'No session to capture', {
      hint:
        'Pass a session id or transcript path. Inside an Xirp session, CHIRP_SESSION_ID is used ' +
        'automatically; otherwise find one with `wctx sessions discover`.',
    });
  }

  const { session, imported } = resolveOrImportSession(db, reference, options);

  const finalized = finalizeSession(
    db,
    { ...options.evidence, sessionId: session.id },
    { extractor: options.extractor ?? 'capture' },
  );

  // Re-read: finalize updates the summary and status.
  const updated = getSession(db, session.id) ?? session;
  return { ...finalized, session: updated, imported, reference };
}
