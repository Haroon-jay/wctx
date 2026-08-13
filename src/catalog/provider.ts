import type { Db } from '../db/connection.js';
import { listRelations } from './relations.js';
import { listRepositories } from './repositories.js';
import { getWorkspaceBySlug, listWorkspaces } from './workspaces.js';
import type { RelationView, Repository, Workspace } from './types.js';

/**
 * Catalog source abstraction.
 *
 * Everything in this prototype reads the local SQLite catalog. The interface exists because the
 * catalog is the one part of the system a team might already have somewhere else — a Backstage or
 * Portal instance already knows which repositories form a system and how they depend on each
 * other. Keeping retrieval behind this seam means such an import would not touch ranking, MCP, or
 * the CLI.
 *
 * Async by design: a remote provider would be.
 */
export interface CatalogProvider {
  readonly id: string;
  getWorkspace(slug: string): Promise<Workspace | null>;
  listWorkspaces(): Promise<Workspace[]>;
  listRepositories(workspaceId: string): Promise<Repository[]>;
  listRelations(workspaceId: string): Promise<RelationView[]>;
}

export class LocalCatalogProvider implements CatalogProvider {
  readonly id = 'local';

  constructor(private readonly db: Db) {}

  getWorkspace(slug: string): Promise<Workspace | null> {
    return Promise.resolve(getWorkspaceBySlug(this.db, slug) ?? null);
  }

  listWorkspaces(): Promise<Workspace[]> {
    return Promise.resolve(listWorkspaces(this.db));
  }

  listRepositories(workspaceId: string): Promise<Repository[]> {
    return Promise.resolve(listRepositories(this.db, { workspaceId }));
  }

  listRelations(workspaceId: string): Promise<RelationView[]> {
    return Promise.resolve(listRelations(this.db, { workspaceRef: workspaceId }));
  }
}

/**
 * Placeholder for sourcing the catalog from a Backstage / Spotify Portal instance.
 *
 * Not implemented, and deliberately so: the prototype must work with no server, no account, and
 * no auth. What a real implementation needs is recorded here so the shape of the work is clear.
 *
 * Sketch:
 * - `GET /api/catalog/entities/by-query?filter=kind=component,spec.system=<system>` for members.
 * - Map Backstage `Component` → our `Repository` (`spec.type` → `repositoryType`), and
 *   `System` → our `Workspace`.
 * - Map relations: `dependsOn` → `depends_on`, `consumesApi` → `consumes_api`,
 *   `providesApi` → `provides_api`, `partOf` → workspace membership.
 * - Repository *paths* are the gap: Backstage stores source locations
 *   (`backstage.io/source-location`), not local checkouts, so a local path mapping would still be
 *   required before any provenance or freshness check could run.
 *
 * The cheaper first step is the offline one: parse `catalog-info.yaml` files found inside
 * already-registered repositories. That needs no server and no token. See
 * docs/research/portal-backstage.md.
 */
export class BackstageCatalogProvider implements CatalogProvider {
  readonly id = 'backstage';

  constructor(private readonly baseUrl: string) {}

  private unsupported(): never {
    throw new Error(
      `BackstageCatalogProvider is a placeholder and is not implemented (baseUrl: ${this.baseUrl}). ` +
        'Use LocalCatalogProvider; see docs/research/portal-backstage.md.',
    );
  }

  getWorkspace(): Promise<Workspace | null> {
    this.unsupported();
  }

  listWorkspaces(): Promise<Workspace[]> {
    this.unsupported();
  }

  listRepositories(): Promise<Repository[]> {
    this.unsupported();
  }

  listRelations(): Promise<RelationView[]> {
    this.unsupported();
  }
}
