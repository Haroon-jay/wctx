import type { Db } from '../db/connection.js';

/**
 * FTS index maintenance.
 *
 * The FTS5 tables are maintained here rather than by SQL triggers, because two of the indexed
 * evidence columns (`paths`, `symbols`) are aggregates over `file_references` — a per-row trigger
 * on `evidence_items` cannot see them, and a trigger on `file_references` would have to re-read
 * the parent row anyway. One explicit reindex function per entity is easier to reason about and
 * easier to test.
 *
 * Every writer is delete-then-insert so reindexing is idempotent.
 */

export interface CatalogIndexEntry {
  kind: 'workspace' | 'repository';
  id: string;
  slug: string;
  name: string;
  description?: string;
}

export function indexCatalogEntity(db: Db, entry: CatalogIndexEntry): void {
  db.prepare(`DELETE FROM catalog_fts WHERE entity_id = ?`).run(entry.id);
  db.prepare(
    `INSERT INTO catalog_fts (entity_kind, entity_id, slug, name, description)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(entry.kind, entry.id, entry.slug, entry.name, entry.description ?? '');
}

export function removeCatalogEntityFromIndex(db: Db, entityId: string): void {
  db.prepare(`DELETE FROM catalog_fts WHERE entity_id = ?`).run(entityId);
}

export function indexSession(
  db: Db,
  session: { id: string; title: string; summary?: string },
): void {
  db.prepare(`DELETE FROM sessions_fts WHERE session_id = ?`).run(session.id);
  db.prepare(`INSERT INTO sessions_fts (session_id, title, summary) VALUES (?, ?, ?)`).run(
    session.id,
    session.title,
    session.summary ?? '',
  );
}

export function removeSessionFromIndex(db: Db, sessionId: string): void {
  db.prepare(`DELETE FROM sessions_fts WHERE session_id = ?`).run(sessionId);
}

/**
 * Rebuilds the FTS row for one evidence item, pulling its file references and catalog context.
 *
 * `paths` gets both the full path and its basename, so a query for `uploadDocument.ts` and a
 * query for `src/upload/uploadDocument.ts` both match. `context` carries the session title
 * and the repository/workspace slugs so that a query naming the repository ranks its evidence up.
 */
export function reindexEvidence(db: Db, evidenceId: string): void {
  const row = db
    .prepare<
      [string],
      {
        id: string;
        title: string;
        body: string;
        session_title: string | null;
        session_summary: string | null;
        repo_slug: string | null;
        workspace_slug: string | null;
      }
    >(
      `SELECT e.id, e.title, e.body,
              s.title   AS session_title,
              s.summary AS session_summary,
              r.slug    AS repo_slug,
              w.slug    AS workspace_slug
         FROM evidence_items e
         LEFT JOIN sessions s     ON s.id = e.session_id
         LEFT JOIN repositories r ON r.id = e.repository_id
         LEFT JOIN workspaces w   ON w.id = COALESCE(e.workspace_id, s.workspace_id)
        WHERE e.id = ?`,
    )
    .get(evidenceId);

  db.prepare(`DELETE FROM evidence_fts WHERE evidence_id = ?`).run(evidenceId);
  if (row === undefined) return;

  const refs = db
    .prepare<[string], { path: string; symbol: string | null }>(
      `SELECT path, symbol FROM file_references WHERE evidence_id = ?`,
    )
    .all(evidenceId);

  const pathTokens = new Set<string>();
  const symbolTokens = new Set<string>();
  for (const ref of refs) {
    pathTokens.add(ref.path);
    const basename = ref.path.split('/').pop();
    if (basename !== undefined && basename !== ref.path) pathTokens.add(basename);
    if (ref.symbol !== null && ref.symbol !== '') symbolTokens.add(ref.symbol);
  }

  const context = [row.session_title, row.repo_slug, row.workspace_slug]
    .filter((value): value is string => value !== null && value !== '')
    .join(' ');

  db.prepare(
    `INSERT INTO evidence_fts (evidence_id, title, body, paths, symbols, context)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.title,
    row.body,
    [...pathTokens].join(' '),
    [...symbolTokens].join(' '),
    context,
  );
}

export function removeEvidenceFromIndex(db: Db, evidenceId: string): void {
  db.prepare(`DELETE FROM evidence_fts WHERE evidence_id = ?`).run(evidenceId);
}

/** Rebuilds every FTS table from the base tables. Used by tests and `wctx doctor --repair`. */
export function reindexAll(db: Db): { evidence: number; sessions: number; catalog: number } {
  db.exec(`DELETE FROM evidence_fts; DELETE FROM sessions_fts; DELETE FROM catalog_fts;`);

  const workspaces = db
    .prepare<[], { id: string; slug: string; name: string; description: string | null }>(
      `SELECT id, slug, name, description FROM workspaces`,
    )
    .all();
  for (const workspace of workspaces) {
    indexCatalogEntity(db, {
      kind: 'workspace',
      id: workspace.id,
      slug: workspace.slug,
      name: workspace.name,
      ...(workspace.description === null ? {} : { description: workspace.description }),
    });
  }

  const repositories = db
    .prepare<[], { id: string; slug: string; name: string; description: string | null }>(
      `SELECT id, slug, name, description FROM repositories`,
    )
    .all();
  for (const repository of repositories) {
    indexCatalogEntity(db, {
      kind: 'repository',
      id: repository.id,
      slug: repository.slug,
      name: repository.name,
      ...(repository.description === null ? {} : { description: repository.description }),
    });
  }

  const sessions = db
    .prepare<[], { id: string; title: string; summary: string | null }>(
      `SELECT id, title, summary FROM sessions`,
    )
    .all();
  for (const session of sessions) {
    indexSession(db, {
      id: session.id,
      title: session.title,
      ...(session.summary === null ? {} : { summary: session.summary }),
    });
  }

  const evidence = db.prepare<[], { id: string }>(`SELECT id FROM evidence_items`).all();
  for (const item of evidence) reindexEvidence(db, item.id);

  return {
    evidence: evidence.length,
    sessions: sessions.length,
    catalog: workspaces.length + repositories.length,
  };
}
