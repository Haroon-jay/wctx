import type { Db } from '../db/connection.js';
import { toWorkspace, type WorkspaceRow } from '../db/repositories/rows.js';
import { duplicate, notFound } from '../shared/errors.js';
import { newId } from '../shared/ids.js';
import { nowIso } from '../shared/time.js';
import { indexCatalogEntity, removeCatalogEntityFromIndex } from '../retrieval/index-writer.js';
import { CreateWorkspaceInput, type Workspace } from './types.js';

export function createWorkspace(db: Db, input: CreateWorkspaceInput): Workspace {
  const parsed = CreateWorkspaceInput.parse(input);
  const existing = getWorkspaceBySlug(db, parsed.slug);
  if (existing !== undefined) {
    throw duplicate(
      `Workspace already exists: ${parsed.slug}`,
      'Use `wctx workspace show` to inspect it.',
    );
  }

  const now = nowIso();
  const workspace: Workspace = {
    id: newId('ws'),
    slug: parsed.slug,
    name: parsed.name ?? parsed.slug,
    createdAt: now,
    updatedAt: now,
  };
  if (parsed.description !== undefined) workspace.description = parsed.description;

  db.prepare(
    `INSERT INTO workspaces (id, slug, name, description, created_at, updated_at)
     VALUES (@id, @slug, @name, @description, @createdAt, @updatedAt)`,
  ).run({
    id: workspace.id,
    slug: workspace.slug,
    name: workspace.name,
    description: workspace.description ?? null,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  });

  indexCatalogEntity(db, {
    kind: 'workspace',
    id: workspace.id,
    slug: workspace.slug,
    name: workspace.name,
    description: workspace.description,
  });

  return workspace;
}

export function getWorkspaceBySlug(db: Db, slug: string): Workspace | undefined {
  const row = db
    .prepare<[string], WorkspaceRow>(`SELECT * FROM workspaces WHERE slug = ?`)
    .get(slug);
  return row === undefined ? undefined : toWorkspace(row);
}

export function getWorkspaceById(db: Db, id: string): Workspace | undefined {
  const row = db.prepare<[string], WorkspaceRow>(`SELECT * FROM workspaces WHERE id = ?`).get(id);
  return row === undefined ? undefined : toWorkspace(row);
}

/** Accepts a slug or an id, so agents can pass back whatever they were given. */
export function resolveWorkspace(db: Db, ref: string): Workspace | undefined {
  return getWorkspaceBySlug(db, ref) ?? getWorkspaceById(db, ref);
}

export function requireWorkspace(db: Db, ref: string): Workspace {
  const workspace = resolveWorkspace(db, ref);
  if (workspace === undefined) {
    throw notFound('Workspace', ref, 'List workspaces with `wctx workspace list`.');
  }
  return workspace;
}

export function listWorkspaces(db: Db): Workspace[] {
  return db
    .prepare<[], WorkspaceRow>(`SELECT * FROM workspaces ORDER BY slug`)
    .all()
    .map(toWorkspace);
}

export interface WorkspaceStats {
  repositories: number;
  sessions: number;
  evidence: number;
  /**
   * Items with a recorded stale or needs-verification verdict.
   *
   * Counts only evidence that has *been checked*. Reporting this alone was actively misleading —
   * a workspace of entirely unchecked evidence showed "0 needing verification", which reads as
   * "nothing to worry about" when the truth is "nothing is known". Always report it alongside
   * `uncheckedEvidence`.
   */
  staleEvidence: number;
  /** Items with no freshness verdict at all. */
  uncheckedEvidence: number;
  unresolvedQuestions: number;
}

/**
 * Counts for a workspace. Evidence is counted through its owning session as well as its own
 * workspace column, because evidence created by a session in this workspace belongs to it even
 * when the evidence points at a repository shared with another workspace.
 */
export function workspaceStats(db: Db, workspaceId: string): WorkspaceStats {
  const counts = db
    .prepare<
      Record<string, string>,
      {
        repositories: number;
        sessions: number;
        evidence: number;
        stale_evidence: number;
        unchecked_evidence: number;
        unresolved: number;
      }
    >(
      `SELECT
         (SELECT COUNT(*) FROM workspace_repositories WHERE workspace_id = @ws) AS repositories,
         (SELECT COUNT(*) FROM sessions WHERE workspace_id = @ws)               AS sessions,
         (SELECT COUNT(*) FROM evidence_items e
            LEFT JOIN sessions s ON s.id = e.session_id
            WHERE e.workspace_id = @ws OR s.workspace_id = @ws)                 AS evidence,
         (SELECT COUNT(*) FROM evidence_items e
            LEFT JOIN freshness_checks f ON f.evidence_id = e.id
            LEFT JOIN sessions s ON s.id = e.session_id
            WHERE (e.workspace_id = @ws OR s.workspace_id = @ws)
              AND (e.status = 'stale' OR f.status IN ('stale','possibly_stale'))) AS stale_evidence,
         (SELECT COUNT(*) FROM evidence_items e
            LEFT JOIN sessions s ON s.id = e.session_id
            WHERE (e.workspace_id = @ws OR s.workspace_id = @ws)
              AND e.kind = 'unresolved_question' AND e.status = 'active')       AS unresolved`,
    )
    .get({ ws: workspaceId });

  return {
    repositories: counts?.repositories ?? 0,
    sessions: counts?.sessions ?? 0,
    evidence: counts?.evidence ?? 0,
    staleEvidence: counts?.stale_evidence ?? 0,
    uncheckedEvidence: counts?.unchecked_evidence ?? 0,
    unresolvedQuestions: counts?.unresolved ?? 0,
  };
}

export interface PurgeResult {
  workspace: string;
  removedMemberships: number;
  removedSessions: number;
  removedEvidence: number;
}

/**
 * Deletes a workspace. Repositories are *not* deleted — they are independent entities that may
 * belong to other workspaces. Sessions and evidence owned by this workspace are removed, since
 * they were captured in its context.
 */
export function purgeWorkspace(db: Db, ref: string): PurgeResult {
  const workspace = requireWorkspace(db, ref);
  return db.transaction(() => {
    const evidence = db
      .prepare<[string, string], { n: number }>(
        `SELECT COUNT(*) AS n FROM evidence_items e
           LEFT JOIN sessions s ON s.id = e.session_id
          WHERE e.workspace_id = ? OR s.workspace_id = ?`,
      )
      .get(workspace.id, workspace.id);
    const sessions = db
      .prepare<[string], { n: number }>(`SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?`)
      .get(workspace.id);
    const memberships = db
      .prepare<[string], { n: number }>(
        `SELECT COUNT(*) AS n FROM workspace_repositories WHERE workspace_id = ?`,
      )
      .get(workspace.id);

    // Evidence and session FTS rows are cleaned up by the session deletion path.
    const sessionIds = db
      .prepare<[string], { id: string }>(`SELECT id FROM sessions WHERE workspace_id = ?`)
      .all(workspace.id)
      .map((row) => row.id);
    for (const sessionId of sessionIds) {
      db.prepare(`DELETE FROM sessions_fts WHERE session_id = ?`).run(sessionId);
      db.prepare(
        `DELETE FROM evidence_fts WHERE evidence_id IN (SELECT id FROM evidence_items WHERE session_id = ?)`,
      ).run(sessionId);
    }

    db.prepare(`DELETE FROM sessions WHERE workspace_id = ?`).run(workspace.id);
    db.prepare(`DELETE FROM workspaces WHERE id = ?`).run(workspace.id);
    removeCatalogEntityFromIndex(db, workspace.id);

    return {
      workspace: workspace.slug,
      removedMemberships: memberships?.n ?? 0,
      removedSessions: sessions?.n ?? 0,
      removedEvidence: evidence?.n ?? 0,
    };
  })();
}
