import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Db } from '../db/connection.js';
import {
  findRepositoryForPath,
  getRepositoryById,
  getRepositoryBySlug,
} from '../catalog/repositories.js';
import { canonicalizePath, headCommit, lastCommitTouching } from '../git/repository.js';
import { removeEvidenceFromIndex, reindexEvidence } from '../retrieval/index-writer.js';
import { invalid, notFound } from '../shared/errors.js';
import { newId } from '../shared/ids.js';
import { nowIso } from '../shared/time.js';
import { requireSession, sessionRepositoryCommit, updateSession } from '../sessions/store.js';
import {
  EvidenceInput,
  FinalizeSessionInput,
  type EvidenceItem,
  type EvidenceKind,
  type EvidenceRelationType,
  type FreshnessStatus,
  type StoredFileReference,
} from './schema.js';

interface EvidenceRow {
  id: string;
  session_id: string;
  session_title: string | null;
  session_source: string | null;
  workspace_id: string | null;
  workspace_slug: string | null;
  repository_id: string | null;
  repository_slug: string | null;
  kind: string;
  title: string;
  body: string;
  confidence: number | null;
  status: string;
  source_commit: string | null;
  extractor: string | null;
  reviewed: number;
  created_at: string;
  updated_at: string;
  freshness_status: string | null;
  freshness_checked_at: string | null;
  freshness_explanation: string | null;
}

const EVIDENCE_SELECT = `
  SELECT e.*,
         s.title  AS session_title,
         s.source AS session_source,
         COALESCE(e.workspace_id, s.workspace_id) AS workspace_id,
         w.slug   AS workspace_slug,
         r.slug   AS repository_slug,
         f.status      AS freshness_status,
         f.checked_at  AS freshness_checked_at,
         f.explanation AS freshness_explanation
    FROM evidence_items e
    LEFT JOIN sessions s          ON s.id = e.session_id
    LEFT JOIN repositories r      ON r.id = e.repository_id
    LEFT JOIN workspaces w        ON w.id = COALESCE(e.workspace_id, s.workspace_id)
    LEFT JOIN freshness_checks f  ON f.evidence_id = e.id`;

function toEvidenceItem(db: Db, row: EvidenceRow): EvidenceItem {
  const item: EvidenceItem = {
    id: row.id,
    sessionId: row.session_id,
    kind: row.kind as EvidenceKind,
    title: row.title,
    body: row.body,
    status: row.status as EvidenceItem['status'],
    reviewed: row.reviewed === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    files: listFileReferences(db, row.id),
  };
  if (row.session_title !== null) item.sessionTitle = row.session_title;
  if (row.session_source !== null) item.sessionSource = row.session_source;
  if (row.workspace_id !== null) item.workspaceId = row.workspace_id;
  if (row.workspace_slug !== null) item.workspaceSlug = row.workspace_slug;
  if (row.repository_id !== null) item.repositoryId = row.repository_id;
  if (row.repository_slug !== null) item.repositorySlug = row.repository_slug;
  if (row.confidence !== null) item.confidence = row.confidence;
  if (row.source_commit !== null) item.sourceCommit = row.source_commit;
  if (row.extractor !== null) item.extractor = row.extractor;
  if (row.freshness_status !== null && row.freshness_checked_at !== null) {
    item.freshness = {
      status: row.freshness_status as FreshnessStatus,
      checkedAt: row.freshness_checked_at,
      ...(row.freshness_explanation === null ? {} : { explanation: row.freshness_explanation }),
    };
  }
  return item;
}

export function listFileReferences(db: Db, evidenceId: string): StoredFileReference[] {
  return db
    .prepare<
      [string],
      {
        id: string;
        path: string;
        symbol: string | null;
        line_start: number | null;
        line_end: number | null;
        relation: string;
        repository_slug: string | null;
      }
    >(
      `SELECT fr.id, fr.path, fr.symbol, fr.line_start, fr.line_end, fr.relation,
              r.slug AS repository_slug
         FROM file_references fr
         LEFT JOIN repositories r ON r.id = fr.repository_id
        WHERE fr.evidence_id = ?
        ORDER BY fr.path`,
    )
    .all(evidenceId)
    .map((row) => {
      const reference: StoredFileReference = {
        id: row.id,
        path: row.path,
        relation: row.relation as StoredFileReference['relation'],
      };
      if (row.symbol !== null) reference.symbol = row.symbol;
      if (row.line_start !== null) reference.lineStart = row.line_start;
      if (row.line_end !== null) reference.lineEnd = row.line_end;
      if (row.repository_slug !== null) reference.repositorySlug = row.repository_slug;
      return reference;
    });
}

export interface CreateEvidenceOptions {
  sessionId: string;
  input: EvidenceInput;
  /** Recorded on the row so a reader can tell a fixture from an LLM from a hand-written item. */
  extractor?: string;
}

/**
 * Creates one evidence item with its file references.
 *
 * Two resolution rules do the real work:
 * - The evidence's repository defaults to the session's primary repository but can point anywhere,
 *   because the interesting case is a session in repo A recording a fact about repo B.
 * - A file reference is resolved to whichever registered repository actually contains it, and its
 *   path is stored repository-relative. That is what makes a later `git diff` against the source
 *   commit possible, and what lets file overlap contribute to ranking.
 */
export function createEvidence(db: Db, options: CreateEvidenceOptions): EvidenceItem {
  const parsed = EvidenceInput.parse(options.input);
  const session = requireSession(db, options.sessionId);

  const repositoryId =
    parsed.repository === undefined
      ? session.primaryRepositoryId
      : resolveRepositoryId(db, parsed.repository);

  const now = nowIso();
  const id = newId('ev');

  db.transaction(() => {
    db.prepare(
      `INSERT INTO evidence_items
         (id, session_id, workspace_id, repository_id, kind, title, body, confidence, status,
          source_commit, extractor, reviewed, created_at, updated_at)
       VALUES
         (@id, @sessionId, @workspaceId, @repositoryId, @kind, @title, @body, @confidence, @status,
          @sourceCommit, @extractor, @reviewed, @now, @now)`,
    ).run({
      id,
      sessionId: session.id,
      workspaceId: session.workspaceId ?? null,
      repositoryId: repositoryId ?? null,
      kind: parsed.kind,
      title: parsed.title,
      body: parsed.body,
      confidence: parsed.confidence ?? null,
      status: parsed.status,
      // Provenance is resolved for the repository the evidence is *about*: the commit that
      // repository was at when the session ran. Falling back to the session's own start commit
      // would attach a SHA from a different repository, which no freshness check could resolve.
      sourceCommit: resolveSourceCommit(
        db,
        session,
        repositoryId,
        parsed.sourceCommit,
        parsed.files.map((file) => file.path),
      ),
      extractor: options.extractor ?? null,
      reviewed: parsed.reviewed ? 1 : 0,
      now,
    });

    const insertFile = db.prepare(
      `INSERT INTO file_references
         (id, evidence_id, repository_id, path, symbol, line_start, line_end, relation)
       VALUES (@id, @evidenceId, @repositoryId, @path, @symbol, @lineStart, @lineEnd, @relation)`,
    );

    for (const file of parsed.files) {
      const resolved = resolveFilePath(db, file.path, file.repository ?? undefined, repositoryId);
      insertFile.run({
        id: newId('ref'),
        evidenceId: id,
        repositoryId: resolved.repositoryId ?? null,
        path: resolved.path,
        symbol: file.symbol ?? null,
        lineStart: file.lineStart ?? null,
        lineEnd: file.lineEnd ?? null,
        relation: file.relation,
      });
    }

    reindexEvidence(db, id);
  })();

  return requireEvidence(db, id);
}

/**
 * Chooses the commit an evidence item is anchored to.
 *
 * Order: an explicit commit, then the HEAD recorded for that repository when the session was
 * imported, then the session's own start commit but *only* when the evidence is about the session's
 * primary repository, then the repository's current HEAD as a last resort. Returning null is better
 * than returning a SHA from the wrong repository: freshness reports `unknown` honestly, instead of
 * failing to resolve a commit that was never in that repository's history.
 */
function resolveSourceCommit(
  db: Db,
  session: { id: string; primaryRepositoryId?: string; startCommit?: string },
  repositoryId: string | undefined,
  explicit: string | undefined,
  filePaths: string[] = [],
): string | null {
  if (explicit !== undefined) return explicit;
  if (repositoryId === undefined) return session.startCommit ?? null;

  // Prefer the last commit that actually touched the attached files. Session HEAD is a proxy that
  // breaks the moment a session spans two branches, or touches code nobody has changed recently:
  // freshness then diffs against a baseline unrelated to the claim.
  const repository = getRepositoryById(db, repositoryId);
  if (repository !== undefined && existsSync(repository.path) && filePaths.length > 0) {
    const touching = lastCommitTouching(repository.path, filePaths);
    if (touching !== undefined) return touching;
  }

  const recorded = sessionRepositoryCommit(db, session.id, repositoryId);
  if (recorded !== undefined) return recorded;

  if (repositoryId === session.primaryRepositoryId && session.startCommit !== undefined) {
    return session.startCommit;
  }

  const fallback = getRepositoryById(db, repositoryId);
  if (fallback !== undefined && existsSync(fallback.path)) {
    return headCommit(fallback.path) ?? null;
  }
  return null;
}

function resolveRepositoryId(db: Db, ref: string): string | undefined {
  const bySlug = getRepositoryBySlug(db, ref);
  if (bySlug !== undefined) return bySlug.id;
  const byId = getRepositoryById(db, ref);
  if (byId !== undefined) return byId.id;
  const byPath = findRepositoryForPath(db, ref);
  return byPath?.id;
}

interface ResolvedPath {
  path: string;
  repositoryId?: string;
}

/**
 * Resolves a file reference to a repository and a repository-relative path.
 *
 * Accepts an absolute path (attributed by longest-prefix match), an explicit repository plus a
 * relative path, or a bare relative path (assumed to be in the evidence's repository). An
 * unresolvable path is still stored — a reference to a file in an unregistered repository is
 * information, and the ranking layer treats a path-only match as weaker than a repository-attributed
 * one anyway.
 */
function resolveFilePath(
  db: Db,
  rawPath: string,
  explicitRepository: string | undefined,
  fallbackRepositoryId: string | undefined,
): ResolvedPath {
  const explicitId =
    explicitRepository === undefined ? undefined : resolveRepositoryId(db, explicitRepository);

  if (isAbsolute(rawPath)) {
    const canonical = canonicalizePath(rawPath);
    const owner = findRepositoryForPath(db, canonical);
    if (owner !== undefined) {
      const prefix = `${owner.path.replace(/\/+$/, '')}/`;
      return {
        repositoryId: owner.id,
        path: canonical.startsWith(prefix) ? canonical.slice(prefix.length) : canonical,
      };
    }
    return explicitId === undefined
      ? { path: canonical }
      : { path: canonical, repositoryId: explicitId };
  }

  const repositoryId = explicitId ?? fallbackRepositoryId;
  const normalized = rawPath.replace(/^\.\//, '');
  return repositoryId === undefined ? { path: normalized } : { path: normalized, repositoryId };
}

export function getEvidence(db: Db, id: string): EvidenceItem | undefined {
  const row = db.prepare<[string], EvidenceRow>(`${EVIDENCE_SELECT} WHERE e.id = ?`).get(id);
  return row === undefined ? undefined : toEvidenceItem(db, row);
}

export function requireEvidence(db: Db, id: string): EvidenceItem {
  const item = getEvidence(db, id);
  if (item === undefined) {
    throw notFound('Evidence', id, 'Find evidence with `wctx search <query>`.');
  }
  return item;
}

export interface ListEvidenceOptions {
  sessionId?: string;
  workspaceId?: string;
  repositoryId?: string;
  kinds?: EvidenceKind[];
  status?: 'active' | 'stale' | 'disputed' | 'superseded';
  limit?: number;
}

export function listEvidence(db: Db, options: ListEvidenceOptions = {}): EvidenceItem[] {
  const clauses: string[] = [];
  const params: Record<string, string | number> = { limit: options.limit ?? 50 };

  if (options.sessionId !== undefined) {
    clauses.push('e.session_id = @sessionId');
    params.sessionId = options.sessionId;
  }
  if (options.workspaceId !== undefined) {
    clauses.push('(e.workspace_id = @workspaceId OR s.workspace_id = @workspaceId)');
    params.workspaceId = options.workspaceId;
  }
  if (options.repositoryId !== undefined) {
    clauses.push('e.repository_id = @repositoryId');
    params.repositoryId = options.repositoryId;
  }
  if (options.status !== undefined) {
    clauses.push('e.status = @status');
    params.status = options.status;
  }
  if (options.kinds !== undefined && options.kinds.length > 0) {
    // Kinds come from a validated enum, so inlining them is safe and avoids dynamic placeholders.
    clauses.push(`e.kind IN (${options.kinds.map((kind) => `'${kind}'`).join(', ')})`);
  }

  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare<Record<string, string | number>, EvidenceRow>(
      `${EVIDENCE_SELECT}${where} ORDER BY e.created_at DESC, e.id LIMIT @limit`,
    )
    .all(params)
    .map((row) => toEvidenceItem(db, row));
}

export interface UpdateEvidenceInput {
  status?: 'active' | 'stale' | 'disputed' | 'superseded';
  confidence?: number;
  reviewed?: boolean;
  title?: string;
  body?: string;
}

export function updateEvidence(db: Db, id: string, input: UpdateEvidenceInput): EvidenceItem {
  const existing = requireEvidence(db, id);
  db.prepare(
    `UPDATE evidence_items
        SET status     = COALESCE(@status, status),
            confidence = COALESCE(@confidence, confidence),
            reviewed   = COALESCE(@reviewed, reviewed),
            title      = COALESCE(@title, title),
            body       = COALESCE(@body, body),
            updated_at = @now
      WHERE id = @id`,
  ).run({
    id: existing.id,
    status: input.status ?? null,
    confidence: input.confidence ?? null,
    reviewed: input.reviewed === undefined ? null : input.reviewed ? 1 : 0,
    title: input.title ?? null,
    body: input.body ?? null,
    now: nowIso(),
  });
  reindexEvidence(db, existing.id);
  return requireEvidence(db, existing.id);
}

export function deleteEvidence(db: Db, id: string): string {
  const existing = requireEvidence(db, id);
  db.transaction(() => {
    db.prepare(`DELETE FROM evidence_items WHERE id = ?`).run(existing.id);
    removeEvidenceFromIndex(db, existing.id);
  })();
  return existing.id;
}

export function relateEvidence(
  db: Db,
  sourceId: string,
  targetId: string,
  type: EvidenceRelationType,
): void {
  const source = requireEvidence(db, sourceId);
  const target = requireEvidence(db, targetId);
  db.prepare(
    `INSERT OR IGNORE INTO evidence_relations (source_evidence_id, target_evidence_id, type, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(source.id, target.id, type, nowIso());

  // Supersession is a lifecycle, not a delete: the superseded item stays retrievable but stops
  // competing with its replacement in ranking.
  if (type === 'supersedes') {
    updateEvidence(db, target.id, { status: 'superseded' });
  }
}

export interface RelatedEvidence {
  id: string;
  title: string;
  kind: EvidenceKind;
  type: EvidenceRelationType;
  direction: 'outgoing' | 'incoming';
}

export function listRelatedEvidence(db: Db, evidenceId: string): RelatedEvidence[] {
  return db
    .prepare<
      [string, string],
      { id: string; title: string; kind: string; type: string; direction: string }
    >(
      `SELECT e.id, e.title, e.kind, r.type, 'outgoing' AS direction
         FROM evidence_relations r
         JOIN evidence_items e ON e.id = r.target_evidence_id
        WHERE r.source_evidence_id = ?
        UNION ALL
       SELECT e.id, e.title, e.kind, r.type, 'incoming' AS direction
         FROM evidence_relations r
         JOIN evidence_items e ON e.id = r.source_evidence_id
        WHERE r.target_evidence_id = ?`,
    )
    .all(evidenceId, evidenceId)
    .map((row) => ({
      id: row.id,
      title: row.title,
      kind: row.kind as EvidenceKind,
      type: row.type as EvidenceRelationType,
      direction: row.direction as 'outgoing' | 'incoming',
    }));
}

export interface FinalizeResult {
  sessionId: string;
  summary: string;
  created: EvidenceItem[];
  countsByKind: Record<string, number>;
}

/**
 * Stores a session summary plus its structured evidence in one transaction.
 *
 * This is the write path an agent reaches through MCP, so it is deliberately all-or-nothing: a
 * partially finalized session would leave evidence attributed to a session whose summary never
 * arrived.
 */
export function finalizeSession(
  db: Db,
  input: unknown,
  options: { extractor?: string } = {},
): FinalizeResult {
  const parsed = FinalizeSessionInput.parse(input);
  // sessionId is optional on the schema so callers can omit it and let `captureSession` resolve the
  // ambient session; by the time it reaches here it must be concrete.
  if (parsed.sessionId === undefined) {
    throw invalid(
      'finalizeSession requires a sessionId',
      'Use captureSession to resolve or import a session first.',
    );
  }
  const session = requireSession(db, parsed.sessionId);

  const queued: EvidenceInput[] = [
    ...parsed.findings.map((item) =>
      EvidenceInput.parse({ ...item, kind: item.kind ?? 'finding' }),
    ),
    ...parsed.decisions.map((item) => EvidenceInput.parse({ ...item, kind: 'decision' })),
    ...parsed.unresolvedQuestions.map((item) =>
      EvidenceInput.parse({ ...item, kind: 'unresolved_question' }),
    ),
    ...parsed.constraints.map((item) => EvidenceInput.parse({ ...item, kind: 'constraint' })),
  ];

  const created = db.transaction(() => {
    updateSession(db, session.id, {
      summary: parsed.summary,
      ...(parsed.markProcessed ? { status: 'processed' as const } : {}),
    });
    return queued.map((item) =>
      createEvidence(db, {
        sessionId: session.id,
        input: item,
        ...(options.extractor === undefined ? {} : { extractor: options.extractor }),
      }),
    );
  })();

  const countsByKind: Record<string, number> = {};
  for (const item of created) {
    countsByKind[item.kind] = (countsByKind[item.kind] ?? 0) + 1;
  }

  return { sessionId: session.id, summary: parsed.summary, created, countsByKind };
}
