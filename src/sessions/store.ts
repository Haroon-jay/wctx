import { copyFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Paths, Config } from '../config/index.js';
import type { Db } from '../db/connection.js';
import {
  findRepositoryForPath,
  getRepositoryById,
  listWorkspacesForRepository,
} from '../catalog/repositories.js';
import type { Repository } from '../catalog/types.js';
import { getWorkspaceBySlug, requireWorkspace } from '../catalog/workspaces.js';
import { canonicalizePath, headCommit, currentBranch } from '../git/repository.js';
import { redact } from '../security/redaction.js';
import { notFound, WctxError } from '../shared/errors.js';
import { contentHash, newId } from '../shared/ids.js';
import { nowIso, toIso } from '../shared/time.js';
import { logger } from '../shared/logger.js';
import { indexSession, removeSessionFromIndex } from '../retrieval/index-writer.js';
import { absolutePathFor, fingerprintSource, summarizeActivity } from './normalize.js';
import type { NormalizedSession, SessionSource } from './schema.js';

export interface StoredSession {
  id: string;
  externalId?: string;
  source: SessionSource;
  title: string;
  workspaceId?: string;
  workspaceSlug?: string;
  primaryRepositoryId?: string;
  primaryRepositorySlug?: string;
  cwd?: string;
  agent?: string;
  model?: string;
  branch?: string;
  startCommit?: string;
  endCommit?: string;
  startedAt?: string;
  endedAt?: string;
  status: 'imported' | 'processed' | 'failed';
  rawTranscriptPath?: string;
  redactedTranscriptPath?: string;
  summary?: string;
  messageCount: number;
  createdAt: string;
  metadata: Record<string, unknown>;
}

interface SessionRow {
  id: string;
  external_id: string | null;
  source: string;
  title: string;
  workspace_id: string | null;
  workspace_slug: string | null;
  primary_repository_id: string | null;
  primary_repository_slug: string | null;
  cwd: string | null;
  agent: string | null;
  model: string | null;
  branch: string | null;
  start_commit: string | null;
  end_commit: string | null;
  started_at: string | null;
  ended_at: string | null;
  status: string;
  raw_transcript_path: string | null;
  summary: string | null;
  message_count: number;
  metadata_json: string;
  created_at: string;
}

const SESSION_SELECT = `
  SELECT s.*, r.slug AS primary_repository_slug, w.slug AS workspace_slug
    FROM sessions s
    LEFT JOIN repositories r ON r.id = s.primary_repository_id
    LEFT JOIN workspaces w   ON w.id = s.workspace_id`;

function toStoredSession(row: SessionRow): StoredSession {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.metadata_json);
    if (parsed !== null && typeof parsed === 'object') metadata = parsed as Record<string, unknown>;
  } catch {
    metadata = {};
  }

  const session: StoredSession = {
    id: row.id,
    source: row.source as SessionSource,
    title: row.title,
    status: row.status as StoredSession['status'],
    messageCount: row.message_count,
    createdAt: row.created_at,
    metadata,
  };
  const assign = <K extends keyof StoredSession>(key: K, value: string | null): void => {
    if (value !== null) session[key] = value as StoredSession[K];
  };
  assign('externalId', row.external_id);
  assign('workspaceId', row.workspace_id);
  assign('workspaceSlug', row.workspace_slug);
  assign('primaryRepositoryId', row.primary_repository_id);
  assign('primaryRepositorySlug', row.primary_repository_slug);
  assign('cwd', row.cwd);
  assign('agent', row.agent);
  assign('model', row.model);
  assign('branch', row.branch);
  assign('startCommit', row.start_commit);
  assign('endCommit', row.end_commit);
  assign('startedAt', row.started_at);
  assign('endedAt', row.ended_at);
  assign('rawTranscriptPath', row.raw_transcript_path);
  assign('summary', row.summary);

  const redacted = metadata.redactedTranscriptPath;
  if (typeof redacted === 'string') session.redactedTranscriptPath = redacted;

  return session;
}

export interface ImportOptions {
  paths: Paths;
  config: Config;
  /** Explicit workspace, overriding inference from the repository. */
  workspace?: string;
  /** Explicit repository reference, overriding inference from cwd. */
  repository?: string;
  /** Copy the transcript into local storage. Default true. */
  storeTranscript?: boolean;
  /** Re-import even when the same content is already present. */
  force?: boolean;
}

export interface ImportResult {
  session: StoredSession;
  /** Repository slugs linked to the session with their role. */
  repositories: Array<{ slug: string; role: string }>;
  eventCount: number;
  rejectedRecords: string[];
  redactionCounts: Record<string, number>;
  /** Set when the transcript could not be attributed to a registered repository. */
  unattributed?: string;
}

/**
 * Persists a normalized session.
 *
 * Repository attribution is the interesting part. A session's *primary* repository comes from its
 * cwd (or an explicit override), but the files it touched frequently live in other repositories —
 * that is the whole premise of the product — so every event path is mapped back to a registered
 * repository and linked with a role. Those links are what let a query from repository B find a
 * session that ran in repository A.
 */
export function importSession(
  db: Db,
  session: NormalizedSession,
  options: ImportOptions,
): ImportResult {
  const fingerprint = contentHash(fingerprintSource(session));

  if (options.force !== true) {
    const existingByHash = db
      .prepare<[string], { id: string }>(`SELECT id FROM sessions WHERE content_hash = ?`)
      .get(fingerprint);
    if (existingByHash !== undefined) {
      throw new WctxError(
        'DUPLICATE',
        `This session has already been imported as ${existingByHash.id}`,
        {
          hint: 'Pass --force to import it again.',
          // Carried so a caller whose intent is "ensure stored" (capture) can resolve to the
          // existing session instead of parsing it out of the message.
          details: { existingSessionId: existingByHash.id },
        },
      );
    }
    if (session.externalId !== undefined) {
      const existingByExternal = db
        .prepare<[string, string], { id: string }>(
          `SELECT id FROM sessions WHERE source = ? AND external_id = ?`,
        )
        .get(session.source, session.externalId);
      if (existingByExternal !== undefined) {
        throw new WctxError(
          'DUPLICATE',
          `Session ${session.externalId} from ${session.source} is already imported as ${existingByExternal.id}`,
          {
            hint: 'Pass --force to import it again.',
            details: { existingSessionId: existingByExternal.id },
          },
        );
      }
    }
  }

  // --- repository and workspace attribution ---------------------------------
  const sessionPath = session.repositoryPath ?? session.cwd;
  const primaryRepository =
    options.repository !== undefined
      ? requireRepositoryRef(db, options.repository)
      : sessionPath === undefined
        ? undefined
        : findRepositoryForPath(db, sessionPath);

  let workspaceId: string | undefined;
  if (options.workspace !== undefined) {
    workspaceId = requireWorkspace(db, options.workspace).id;
  } else if (primaryRepository !== undefined) {
    const workspaces = listWorkspacesForRepository(db, primaryRepository.id);
    // A repository in exactly one workspace makes attribution unambiguous. With several, we leave
    // it unset rather than guessing, and evidence can still be found through the repository.
    const only = workspaces.length === 1 ? workspaces[0] : undefined;
    if (only !== undefined) workspaceId = getWorkspaceBySlug(db, only.slug)?.id;
  }

  // --- git provenance -------------------------------------------------------
  // Prefer what the transcript recorded; fall back to the repository's current state, which is at
  // least a defensible lower bound for "what the session saw".
  let startCommit = session.startCommit;
  let branch = session.branch;
  if (primaryRepository !== undefined && existsSync(primaryRepository.path)) {
    if (startCommit === undefined) startCommit = headCommit(primaryRepository.path);
    if (branch === undefined) branch = currentBranch(primaryRepository.path);
  }

  const sessionId = newId('ses');
  const now = nowIso();

  // --- transcript storage ---------------------------------------------------
  let rawTranscriptPath: string | undefined;
  let redactedTranscriptPath: string | undefined;
  let redactionCounts: Record<string, number> = {};

  if (options.storeTranscript !== false) {
    const stored = storeTranscript(sessionId, session, options);
    rawTranscriptPath = stored.rawPath;
    redactedTranscriptPath = stored.redactedPath;
    redactionCounts = stored.counts;
  }

  const metadata: Record<string, unknown> = { ...session.metadata };
  if (redactedTranscriptPath !== undefined)
    metadata.redactedTranscriptPath = redactedTranscriptPath;
  if (session.sourcePath !== undefined) metadata.sourcePath = session.sourcePath;
  if (Object.keys(redactionCounts).length > 0) metadata.redactionCounts = redactionCounts;

  const eventPaths: Array<{ repositoryId: string; role: 'referenced' | 'modified' }> = [];

  db.transaction(() => {
    db.prepare(
      `INSERT INTO sessions
         (id, external_id, source, title, workspace_id, primary_repository_id, cwd, agent, model,
          branch, start_commit, end_commit, started_at, ended_at, status, raw_transcript_path,
          summary, message_count, content_hash, metadata_json, created_at)
       VALUES
         (@id, @externalId, @source, @title, @workspaceId, @repositoryId, @cwd, @agent, @model,
          @branch, @startCommit, @endCommit, @startedAt, @endedAt, @status, @rawTranscriptPath,
          @summary, @messageCount, @contentHash, @metadata, @createdAt)`,
    ).run({
      id: sessionId,
      externalId: session.externalId ?? null,
      source: session.source,
      title: session.title,
      workspaceId: workspaceId ?? null,
      repositoryId: primaryRepository?.id ?? null,
      cwd: session.cwd ?? null,
      agent: session.agent ?? null,
      model: session.model ?? null,
      branch: branch ?? null,
      startCommit: startCommit ?? null,
      endCommit: session.endCommit ?? null,
      startedAt: toIso(session.startedAt) ?? null,
      endedAt: toIso(session.endedAt) ?? null,
      status: 'imported',
      rawTranscriptPath: rawTranscriptPath ?? null,
      summary: session.summary ?? null,
      messageCount: session.messages.length,
      contentHash: options.force === true ? null : fingerprint,
      metadata: JSON.stringify(metadata),
      createdAt: now,
    });

    if (primaryRepository !== undefined) {
      linkRepository(db, sessionId, primaryRepository.id, 'primary', startCommit);
    }

    // --- events ------------------------------------------------------------
    const insertEvent = db.prepare(
      `INSERT INTO session_events
         (session_id, seq, type, occurred_at, repository_id, file_path, symbol, tool_name, detail)
       VALUES (@sessionId, @seq, @type, @occurredAt, @repositoryId, @filePath, @symbol, @toolName, @detail)`,
    );

    for (const [index, event] of session.events.entries()) {
      let repositoryId: string | undefined;
      let storedPath = event.filePath;

      if (event.filePath !== undefined) {
        const absolute = absolutePathFor(event.filePath, event, session);
        if (absolute !== undefined) {
          const repository = findRepositoryForPath(db, absolute);
          if (repository !== undefined) {
            repositoryId = repository.id;
            // Store repository-relative paths: they survive the repository moving on disk, and
            // they are what git diff speaks.
            storedPath = relativeTo(repository.path, canonicalizePath(absolute));
            if (repository.id !== primaryRepository?.id) {
              eventPaths.push({
                repositoryId: repository.id,
                role:
                  event.type === 'file_write' || event.type === 'file_edit'
                    ? 'modified'
                    : 'referenced',
              });
            }
          }
        }
      }

      insertEvent.run({
        sessionId,
        seq: index,
        type: event.type,
        occurredAt: toIso(event.timestamp) ?? null,
        repositoryId: repositoryId ?? null,
        filePath: storedPath ?? null,
        symbol: event.symbol ?? null,
        toolName: event.toolName ?? null,
        detail: event.detail ?? null,
      });
    }

    // A repository that was modified outranks one that was merely referenced.
    const roles = new Map<string, 'referenced' | 'modified'>();
    for (const entry of eventPaths) {
      if (entry.role === 'modified' || !roles.has(entry.repositoryId)) {
        roles.set(entry.repositoryId, entry.role);
      }
    }
    for (const [repositoryId, role] of roles) {
      linkRepository(db, sessionId, repositoryId, role);
    }

    indexSession(db, {
      id: sessionId,
      title: session.title,
      ...(session.summary === undefined ? {} : { summary: session.summary }),
    });
  })();

  const stored = requireSession(db, sessionId);
  const result: ImportResult = {
    session: stored,
    repositories: listSessionRepositories(db, sessionId),
    eventCount: session.events.length,
    rejectedRecords: [],
    redactionCounts,
  };
  if (primaryRepository === undefined) {
    result.unattributed =
      sessionPath === undefined
        ? 'The transcript records no working directory, so no repository could be attributed.'
        : `No registered repository contains ${sessionPath}`;
  }
  return result;
}

/** Resolves a repository reference by slug, id, or containing path. */
function requireRepositoryRef(db: Db, ref: string): Repository {
  const bySlugOrId = db
    .prepare<[string, string], { id: string }>(
      `SELECT id FROM repositories WHERE slug = ? OR id = ?`,
    )
    .get(ref, ref);
  if (bySlugOrId !== undefined) {
    const repository = getRepositoryById(db, bySlugOrId.id);
    if (repository !== undefined) return repository;
  }
  const byPath = findRepositoryForPath(db, ref);
  if (byPath !== undefined) return byPath;
  throw notFound('Repository', ref, 'Register it first with `wctx repo add`.');
}

function relativeTo(repositoryPath: string, absolutePath: string): string {
  const prefix = `${repositoryPath.replace(/\/+$/, '')}/`;
  return absolutePath.startsWith(prefix) ? absolutePath.slice(prefix.length) : absolutePath;
}

/**
 * Links a repository to a session, recording that repository's own HEAD.
 *
 * The commit is per-repository because provenance is per-repository: a finding about uploadSdk needs
 * uploadSdk's SHA, not the SHA of whichever repository the session happened to run in.
 */
export function linkRepository(
  db: Db,
  sessionId: string,
  repositoryId: string,
  role: 'primary' | 'referenced' | 'modified' | 'related',
  headCommitOverride?: string,
): void {
  let head = headCommitOverride;
  if (head === undefined) {
    const repository = getRepositoryById(db, repositoryId);
    if (repository !== undefined && existsSync(repository.path)) {
      head = headCommit(repository.path);
    }
  }
  db.prepare(
    `INSERT INTO session_repositories (session_id, repository_id, role, head_commit)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (session_id, repository_id, role)
       DO UPDATE SET head_commit = COALESCE(excluded.head_commit, head_commit)`,
  ).run(sessionId, repositoryId, role, head ?? null);
}

/** The commit this session saw in a given repository, if it was recorded. */
export function sessionRepositoryCommit(
  db: Db,
  sessionId: string,
  repositoryId: string,
): string | undefined {
  const row = db
    .prepare<[string, string], { head_commit: string | null }>(
      `SELECT head_commit FROM session_repositories
        WHERE session_id = ? AND repository_id = ? AND head_commit IS NOT NULL
        LIMIT 1`,
    )
    .get(sessionId, repositoryId);
  return row?.head_commit ?? undefined;
}

interface StoredTranscript {
  rawPath: string;
  redactedPath?: string;
  counts: Record<string, number>;
}

/**
 * Copies the transcript into our own data directory.
 *
 * This is not redundant storage. Claude Code deletes transcripts older than `cleanupPeriodDays`
 * (30 by default), so evidence whose provenance points at the harness's file would silently lose
 * its source. A redacted copy is written alongside, and it — not the raw file — is what any
 * transcript-returning API serves.
 */
function storeTranscript(
  sessionId: string,
  session: NormalizedSession,
  options: ImportOptions,
): StoredTranscript {
  const rawPath = join(options.paths.transcripts, `${sessionId}.jsonl`);

  if (session.sourcePath !== undefined && existsSync(session.sourcePath)) {
    copyFileSync(session.sourcePath, rawPath);
  } else {
    // Sources without a file on disk (the Xirp CLI, fixtures) get their normalized messages
    // serialized so the transcript is still inspectable.
    const lines = session.messages.map((message) => JSON.stringify(message)).join('\n');
    writeFileSync(rawPath, `${lines}\n`, 'utf8');
  }

  const redaction = redact(readFileSync(rawPath, 'utf8'), {
    enabled: options.config.redaction.enabled,
    extraPatterns: options.config.redaction.extraPatterns,
  });

  const result: StoredTranscript = { rawPath, counts: redaction.counts };
  const redactedPath = join(options.paths.redacted, `${sessionId}.jsonl`);
  writeFileSync(redactedPath, redaction.text, 'utf8');
  result.redactedPath = redactedPath;

  if (redaction.total > 0) {
    logger.warn('redacted secret-like content from transcript', {
      session: sessionId,
      replacements: redaction.total,
    });
  }
  return result;
}

export function getSession(db: Db, id: string): StoredSession | undefined {
  const row = db.prepare<[string], SessionRow>(`${SESSION_SELECT} WHERE s.id = ?`).get(id);
  if (row !== undefined) return toStoredSession(row);
  // Also accept an external id, since that is what a user copies out of their agent.
  const byExternal = db
    .prepare<[string], SessionRow>(`${SESSION_SELECT} WHERE s.external_id = ?`)
    .get(id);
  return byExternal === undefined ? undefined : toStoredSession(byExternal);
}

export function requireSession(db: Db, id: string): StoredSession {
  const session = getSession(db, id);
  if (session === undefined) {
    throw notFound('Session', id, 'List sessions with `wctx sessions list`.');
  }
  return session;
}

export interface ListSessionsOptions {
  workspaceId?: string;
  repositoryId?: string;
  source?: SessionSource;
  limit?: number;
}

export function listSessions(db: Db, options: ListSessionsOptions = {}): StoredSession[] {
  const clauses: string[] = [];
  const params: Record<string, string | number> = {};
  if (options.workspaceId !== undefined) {
    clauses.push('s.workspace_id = @workspaceId');
    params.workspaceId = options.workspaceId;
  }
  if (options.repositoryId !== undefined) {
    clauses.push(
      '(s.primary_repository_id = @repositoryId OR EXISTS (SELECT 1 FROM session_repositories sr WHERE sr.session_id = s.id AND sr.repository_id = @repositoryId))',
    );
    params.repositoryId = options.repositoryId;
  }
  if (options.source !== undefined) {
    clauses.push('s.source = @source');
    params.source = options.source;
  }
  params.limit = options.limit ?? 50;

  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare<Record<string, string | number>, SessionRow>(
      `${SESSION_SELECT}${where}
        ORDER BY COALESCE(s.started_at, s.created_at) DESC
        LIMIT @limit`,
    )
    .all(params)
    .map(toStoredSession);
}

export function listSessionRepositories(
  db: Db,
  sessionId: string,
): Array<{ slug: string; role: string; commit?: string }> {
  return db
    .prepare<[string], { slug: string; role: string; head_commit: string | null }>(
      `SELECT r.slug, sr.role, sr.head_commit
         FROM session_repositories sr
         JOIN repositories r ON r.id = sr.repository_id
        WHERE sr.session_id = ?
        ORDER BY CASE sr.role WHEN 'primary' THEN 0 WHEN 'modified' THEN 1 ELSE 2 END, r.slug`,
    )
    .all(sessionId)
    .map((row) => ({
      slug: row.slug,
      role: row.role,
      ...(row.head_commit === null ? {} : { commit: row.head_commit }),
    }));
}

export interface SessionEventRow {
  seq: number;
  type: string;
  occurredAt?: string;
  filePath?: string;
  symbol?: string;
  toolName?: string;
  detail?: string;
  repositorySlug?: string;
}

export function listSessionEvents(db: Db, sessionId: string): SessionEventRow[] {
  return db
    .prepare<
      [string],
      {
        seq: number;
        type: string;
        occurred_at: string | null;
        file_path: string | null;
        symbol: string | null;
        tool_name: string | null;
        detail: string | null;
        repository_slug: string | null;
      }
    >(
      `SELECT e.seq, e.type, e.occurred_at, e.file_path, e.symbol, e.tool_name, e.detail,
              r.slug AS repository_slug
         FROM session_events e
         LEFT JOIN repositories r ON r.id = e.repository_id
        WHERE e.session_id = ?
        ORDER BY e.seq`,
    )
    .all(sessionId)
    .map((row) => {
      const event: SessionEventRow = { seq: row.seq, type: row.type };
      if (row.occurred_at !== null) event.occurredAt = row.occurred_at;
      if (row.file_path !== null) event.filePath = row.file_path;
      if (row.symbol !== null) event.symbol = row.symbol;
      if (row.tool_name !== null) event.toolName = row.tool_name;
      if (row.detail !== null) event.detail = row.detail;
      if (row.repository_slug !== null) event.repositorySlug = row.repository_slug;
      return event;
    });
}

/** Activity summary for a stored session, derived from its persisted events. */
export function sessionActivity(db: Db, sessionId: string) {
  const events = listSessionEvents(db, sessionId).map((event) => ({
    type: event.type as
      'file_read' | 'file_write' | 'file_edit' | 'command' | 'search' | 'error' | 'other',
    ...(event.filePath === undefined ? {} : { filePath: event.filePath }),
    ...(event.detail === undefined ? {} : { detail: event.detail }),
  }));
  return summarizeActivity(events);
}

export interface UpdateSessionInput {
  summary?: string;
  status?: 'imported' | 'processed' | 'failed';
  endCommit?: string;
  endedAt?: string;
}

export function updateSession(db: Db, sessionId: string, input: UpdateSessionInput): StoredSession {
  const session = requireSession(db, sessionId);
  db.prepare(
    `UPDATE sessions
        SET summary = COALESCE(@summary, summary),
            status = COALESCE(@status, status),
            end_commit = COALESCE(@endCommit, end_commit),
            ended_at = COALESCE(@endedAt, ended_at)
      WHERE id = @id`,
  ).run({
    id: session.id,
    summary: input.summary ?? null,
    status: input.status ?? null,
    endCommit: input.endCommit ?? null,
    endedAt: input.endedAt ?? null,
  });

  const updated = requireSession(db, session.id);
  indexSession(db, {
    id: updated.id,
    title: updated.title,
    ...(updated.summary === undefined ? {} : { summary: updated.summary }),
  });
  return updated;
}

export interface DeleteSessionResult {
  id: string;
  removedEvidence: number;
  removedTranscripts: string[];
}

/**
 * Deletes a session. Raw transcript deletion and structured evidence deletion are independently
 * possible: `keepEvidence` detaches nothing (evidence is owned by the session and cascades), while
 * `keepTranscript` leaves the local transcript copies in place.
 */
export function deleteSession(
  db: Db,
  id: string,
  options: { keepTranscript?: boolean } = {},
): DeleteSessionResult {
  const session = requireSession(db, id);
  const evidenceCount =
    db
      .prepare<[string], { n: number }>(
        `SELECT COUNT(*) AS n FROM evidence_items WHERE session_id = ?`,
      )
      .get(session.id)?.n ?? 0;

  const removedTranscripts: string[] = [];
  db.transaction(() => {
    db.prepare(
      `DELETE FROM evidence_fts WHERE evidence_id IN (SELECT id FROM evidence_items WHERE session_id = ?)`,
    ).run(session.id);
    removeSessionFromIndex(db, session.id);
    db.prepare(`DELETE FROM sessions WHERE id = ?`).run(session.id);
  })();

  if (options.keepTranscript !== true) {
    for (const path of [session.rawTranscriptPath, session.redactedTranscriptPath]) {
      if (path !== undefined && existsSync(path)) {
        try {
          // Deleting files happens after the transaction: a filesystem failure must not leave the
          // database inconsistent.
          unlinkSync(path);
          removedTranscripts.push(path);
        } catch (error) {
          logger.warn('could not delete transcript file', {
            path: basename(path),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  return { id: session.id, removedEvidence: evidenceCount, removedTranscripts };
}

/** Reads the stored transcript, preferring the redacted copy. */
export function readTranscript(
  session: StoredSession,
  options: { raw?: boolean } = {},
): string | undefined {
  const path =
    options.raw === true
      ? session.rawTranscriptPath
      : (session.redactedTranscriptPath ?? session.rawTranscriptPath);
  if (path === undefined || !existsSync(path)) return undefined;
  return readFileSync(path, 'utf8');
}
