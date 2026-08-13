import type { Db } from '../db/connection.js';
import { toRelation, type RelationRow, type RepositoryRow } from '../db/repositories/rows.js';
import { toRepository } from '../db/repositories/rows.js';
import { duplicate, invalid } from '../shared/errors.js';
import { newId } from '../shared/ids.js';
import { nowIso } from '../shared/time.js';
import { requireRepository } from './repositories.js';
import { requireWorkspace } from './workspaces.js';
import {
  AddRelationInput,
  type RelatedRepository,
  type RelationType,
  type RelationView,
  type RepositoryRelation,
} from './types.js';

export function addRelation(db: Db, input: AddRelationInput): RelationView {
  const parsed = AddRelationInput.parse(input);
  const source = requireRepository(db, parsed.source);
  const target = requireRepository(db, parsed.target);

  if (source.id === target.id) {
    throw invalid('A repository cannot relate to itself');
  }

  const existing = db
    .prepare<[string, string, string], RelationRow>(
      `SELECT * FROM repository_relations
        WHERE source_repository_id = ? AND target_repository_id = ? AND type = ?`,
    )
    .get(source.id, target.id, parsed.type);
  if (existing !== undefined) {
    throw duplicate(`Relation already exists: ${source.slug} --${parsed.type}--> ${target.slug}`);
  }

  const relation: RepositoryRelation = {
    id: newId('rel'),
    sourceRepositoryId: source.id,
    targetRepositoryId: target.id,
    type: parsed.type,
    createdAt: nowIso(),
  };
  if (parsed.evidence !== undefined) relation.evidence = parsed.evidence;

  db.prepare(
    `INSERT INTO repository_relations (id, source_repository_id, target_repository_id, type, evidence, created_at)
     VALUES (@id, @source, @target, @type, @evidence, @createdAt)`,
  ).run({
    id: relation.id,
    source: relation.sourceRepositoryId,
    target: relation.targetRepositoryId,
    type: relation.type,
    evidence: relation.evidence ?? null,
    createdAt: relation.createdAt,
  });

  return { ...relation, sourceSlug: source.slug, targetSlug: target.slug };
}

interface RelationViewRow extends RelationRow {
  source_slug: string;
  target_slug: string;
}

const toRelationView = (row: RelationViewRow): RelationView => ({
  ...toRelation(row),
  sourceSlug: row.source_slug,
  targetSlug: row.target_slug,
});

export interface ListRelationsOptions {
  workspaceRef?: string;
  repositoryRef?: string;
}

export function listRelations(db: Db, options: ListRelationsOptions = {}): RelationView[] {
  const base = `SELECT rel.*, src.slug AS source_slug, tgt.slug AS target_slug
                  FROM repository_relations rel
                  JOIN repositories src ON src.id = rel.source_repository_id
                  JOIN repositories tgt ON tgt.id = rel.target_repository_id`;

  if (options.workspaceRef !== undefined) {
    const workspace = requireWorkspace(db, options.workspaceRef);
    // A relation belongs to a workspace when both endpoints are members: an edge to a repository
    // outside the workspace is real, but it is not this workspace's topology.
    return db
      .prepare<[string, string], RelationViewRow>(
        `${base}
          WHERE rel.source_repository_id IN
                  (SELECT repository_id FROM workspace_repositories WHERE workspace_id = ?)
            AND rel.target_repository_id IN
                  (SELECT repository_id FROM workspace_repositories WHERE workspace_id = ?)
          ORDER BY source_slug, target_slug`,
      )
      .all(workspace.id, workspace.id)
      .map(toRelationView);
  }

  if (options.repositoryRef !== undefined) {
    const repository = requireRepository(db, options.repositoryRef);
    return db
      .prepare<[string, string], RelationViewRow>(
        `${base}
          WHERE rel.source_repository_id = ? OR rel.target_repository_id = ?
          ORDER BY source_slug, target_slug`,
      )
      .all(repository.id, repository.id)
      .map(toRelationView);
  }

  return db
    .prepare<[], RelationViewRow>(`${base} ORDER BY source_slug, target_slug`)
    .all()
    .map(toRelationView);
}

export function removeRelation(
  db: Db,
  source: string,
  target: string,
  type: RelationType,
): boolean {
  const sourceRepo = requireRepository(db, source);
  const targetRepo = requireRepository(db, target);
  const result = db
    .prepare(
      `DELETE FROM repository_relations
        WHERE source_repository_id = ? AND target_repository_id = ? AND type = ?`,
    )
    .run(sourceRepo.id, targetRepo.id, type);
  return result.changes > 0;
}

/**
 * Breadth-first traversal of the relation graph from `repositoryId`.
 *
 * Traversal follows edges in **both** directions. If `docs-ui` uses `uploadSdk`, then a session in
 * `uploadSdk` should still be able to find what `docs-ui` learned — that inverse hop is the primary
 * use case of the whole product. The `direction` field records how the neighbour was reached so
 * ranking can say "a direct dependency" versus "a direct consumer" instead of a vague "related".
 */
export function relatedRepositories(
  db: Db,
  repositoryId: string,
  maxDepth = 2,
): RelatedRepository[] {
  const outgoing = db.prepare<[string], { id: string; type: string }>(
    `SELECT target_repository_id AS id, type FROM repository_relations WHERE source_repository_id = ?`,
  );
  const incoming = db.prepare<[string], { id: string; type: string }>(
    `SELECT source_repository_id AS id, type FROM repository_relations WHERE target_repository_id = ?`,
  );
  const getRepo = db.prepare<[string], RepositoryRow>(`SELECT * FROM repositories WHERE id = ?`);

  const seen = new Map<string, RelatedRepository>();
  let frontier: Array<{ id: string; depth: number }> = [{ id: repositoryId, depth: 0 }];
  const visited = new Set<string>([repositoryId]);

  while (frontier.length > 0) {
    const next: Array<{ id: string; depth: number }> = [];
    for (const node of frontier) {
      if (node.depth >= maxDepth) continue;
      const neighbours: Array<{ id: string; type: string; direction: 'outgoing' | 'incoming' }> = [
        ...outgoing.all(node.id).map((row) => ({ ...row, direction: 'outgoing' as const })),
        ...incoming.all(node.id).map((row) => ({ ...row, direction: 'incoming' as const })),
      ];

      for (const neighbour of neighbours) {
        if (neighbour.id === repositoryId) continue;
        const depth = node.depth + 1;
        const already = seen.get(neighbour.id);

        if (already === undefined) {
          const row = getRepo.get(neighbour.id);
          if (row === undefined) continue;
          seen.set(neighbour.id, {
            repository: toRepository(row),
            depth,
            direction: neighbour.direction,
            viaTypes: depth === 1 ? [neighbour.type as RelationType] : [],
          });
        } else if (already.depth === depth) {
          // Same distance by a different edge: remember every relation type, and mark the
          // direction as mixed when both an outgoing and an incoming edge exist.
          if (depth === 1 && !already.viaTypes.includes(neighbour.type as RelationType)) {
            already.viaTypes.push(neighbour.type as RelationType);
          }
          if (already.direction !== neighbour.direction) already.direction = 'mixed';
        }

        if (!visited.has(neighbour.id)) {
          visited.add(neighbour.id);
          next.push({ id: neighbour.id, depth });
        }
      }
    }
    frontier = next;
  }

  return [...seen.values()].toSorted(
    (a, b) => a.depth - b.depth || a.repository.slug.localeCompare(b.repository.slug),
  );
}

/** Convenience map of repository id → traversal result, used by ranking. */
export function relatedRepositoryMap(
  db: Db,
  repositoryId: string,
  maxDepth = 2,
): Map<string, RelatedRepository> {
  return new Map(
    relatedRepositories(db, repositoryId, maxDepth).map((related) => [
      related.repository.id,
      related,
    ]),
  );
}
