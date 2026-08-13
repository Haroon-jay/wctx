import { existsSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { Db } from '../db/connection.js';
import { canonicalizePath, snapshot } from '../git/repository.js';
import { toRepository, type RepositoryRow } from '../db/repositories/rows.js';
import { duplicate, invalid, notFound, WctxError } from '../shared/errors.js';
import { newId, slugify } from '../shared/ids.js';
import { nowIso } from '../shared/time.js';
import { indexCatalogEntity, removeCatalogEntityFromIndex } from '../retrieval/index-writer.js';
import { requireWorkspace } from './workspaces.js';
import { AddRepositoryInput, type Repository, type Workspace } from './types.js';

export interface AddRepositoryResult {
  repository: Repository;
  workspace?: Workspace;
  /** True when the repository already existed and was only added to a workspace. */
  alreadyRegistered: boolean;
  git?: { head?: string; branch?: string; remote?: string };
}

export function addRepository(db: Db, input: AddRepositoryInput): AddRepositoryResult {
  const parsed = AddRepositoryInput.parse(input);

  const requestedPath = canonicalizePath(parsed.path);
  if (!existsSync(requestedPath)) {
    throw invalid(`Path does not exist: ${requestedPath}`);
  }
  if (!statSync(requestedPath).isDirectory()) {
    throw invalid(`Path is not a directory: ${requestedPath}`);
  }

  // Register the repository *root*, not the subdirectory the user happened to be standing in.
  // Otherwise `wctx repo add ./src` and `wctx repo add .` become two repositories.
  const git = snapshot(requestedPath);
  if (git === undefined && !parsed.allowNonGit) {
    throw new WctxError('INVALID_INPUT', `Not inside a git repository: ${requestedPath}`, {
      hint: 'Pass --allow-non-git to register it anyway (provenance and freshness will be limited).',
    });
  }
  const canonicalPath = git?.root ?? requestedPath;

  const existing = getRepositoryByPath(db, canonicalPath);
  const workspace =
    parsed.workspace === undefined ? undefined : requireWorkspace(db, parsed.workspace);

  if (existing !== undefined) {
    if (workspace !== undefined)
      addRepositoryToWorkspace(db, workspace.id, existing.id, parsed.role);
    const result: AddRepositoryResult = { repository: existing, alreadyRegistered: true };
    if (workspace !== undefined) result.workspace = workspace;
    return result;
  }

  const slug = parsed.slug ?? uniqueSlug(db, slugify(basename(canonicalPath)));
  if (getRepositoryBySlug(db, slug) !== undefined) {
    throw duplicate(
      `Repository slug already in use: ${slug}`,
      'Pass --slug to choose a different one.',
    );
  }

  const now = nowIso();
  const repository: Repository = {
    id: newId('repo'),
    slug,
    name: parsed.name ?? basename(canonicalPath),
    path: canonicalPath,
    repositoryType: parsed.type ?? 'other',
    createdAt: now,
    updatedAt: now,
  };
  if (git?.remote !== undefined) repository.gitRemote = git.remote;
  if (git?.defaultBranch !== undefined) repository.defaultBranch = git.defaultBranch;
  if (parsed.description !== undefined) repository.description = parsed.description;

  db.transaction(() => {
    db.prepare(
      `INSERT INTO repositories
         (id, slug, name, canonical_path, git_remote, default_branch, repository_type,
          description, created_at, updated_at)
       VALUES (@id, @slug, @name, @path, @remote, @branch, @type, @description, @now, @now)`,
    ).run({
      id: repository.id,
      slug: repository.slug,
      name: repository.name,
      path: repository.path,
      remote: repository.gitRemote ?? null,
      branch: repository.defaultBranch ?? null,
      type: repository.repositoryType,
      description: repository.description ?? null,
      now,
    });
    indexCatalogEntity(db, {
      kind: 'repository',
      id: repository.id,
      slug: repository.slug,
      name: repository.name,
      ...(repository.description === undefined ? {} : { description: repository.description }),
    });
    if (workspace !== undefined) {
      addRepositoryToWorkspace(db, workspace.id, repository.id, parsed.role);
    }
  })();

  const result: AddRepositoryResult = { repository, alreadyRegistered: false };
  if (workspace !== undefined) result.workspace = workspace;
  if (git !== undefined) {
    const gitInfo: { head?: string; branch?: string; remote?: string } = {};
    if (git.head !== undefined) gitInfo.head = git.head;
    if (git.branch !== undefined) gitInfo.branch = git.branch;
    if (git.remote !== undefined) gitInfo.remote = git.remote;
    result.git = gitInfo;
  }
  return result;
}

function uniqueSlug(db: Db, base: string): string {
  if (getRepositoryBySlug(db, base) === undefined) return base;
  for (let suffix = 2; suffix < 100; suffix += 1) {
    const candidate = `${base}-${suffix}`.slice(0, 64);
    if (getRepositoryBySlug(db, candidate) === undefined) return candidate;
  }
  throw duplicate(`Could not derive a unique slug from "${base}"`, 'Pass --slug explicitly.');
}

export function addRepositoryToWorkspace(
  db: Db,
  workspaceId: string,
  repositoryId: string,
  role?: string,
): void {
  db.prepare(
    `INSERT INTO workspace_repositories (workspace_id, repository_id, role, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (workspace_id, repository_id) DO UPDATE SET role = COALESCE(excluded.role, role)`,
  ).run(workspaceId, repositoryId, role ?? null, nowIso());
}

export function getRepositoryBySlug(db: Db, slug: string): Repository | undefined {
  const row = db
    .prepare<[string], RepositoryRow>(`SELECT * FROM repositories WHERE slug = ?`)
    .get(slug);
  return row === undefined ? undefined : toRepository(row);
}

export function getRepositoryById(db: Db, id: string): Repository | undefined {
  const row = db
    .prepare<[string], RepositoryRow>(`SELECT * FROM repositories WHERE id = ?`)
    .get(id);
  return row === undefined ? undefined : toRepository(row);
}

export function getRepositoryByPath(db: Db, path: string): Repository | undefined {
  const row = db
    .prepare<[string], RepositoryRow>(`SELECT * FROM repositories WHERE canonical_path = ?`)
    .get(canonicalizePath(path));
  return row === undefined ? undefined : toRepository(row);
}

/**
 * Resolves a repository reference the way a caller is likely to supply one: slug, id, or a
 * filesystem path (including a path *inside* the repository).
 */
export function resolveRepository(db: Db, ref: string): Repository | undefined {
  const bySlug = getRepositoryBySlug(db, ref);
  if (bySlug !== undefined) return bySlug;
  const byId = getRepositoryById(db, ref);
  if (byId !== undefined) return byId;
  if (ref.includes('/') || ref === '.' || ref === '..') return findRepositoryForPath(db, ref);
  return undefined;
}

export function requireRepository(db: Db, ref: string): Repository {
  const repository = resolveRepository(db, ref);
  if (repository === undefined) {
    throw notFound('Repository', ref, 'List repositories with `wctx repo list`.');
  }
  return repository;
}

/**
 * Finds the registered repository containing `path`, choosing the longest matching canonical path
 * so that a repository nested inside another wins over its parent.
 *
 * This is how a session's `cwd` becomes a repository attribution.
 */
export function findRepositoryForPath(db: Db, path: string): Repository | undefined {
  const target = canonicalizePath(path);
  const candidates = db
    .prepare<[], RepositoryRow>(`SELECT * FROM repositories ORDER BY LENGTH(canonical_path) DESC`)
    .all();
  for (const row of candidates) {
    if (target === row.canonical_path || target.startsWith(`${row.canonical_path}/`)) {
      return toRepository(row);
    }
  }
  return undefined;
}

export interface ListRepositoriesOptions {
  workspaceId?: string;
}

export function listRepositories(db: Db, options: ListRepositoriesOptions = {}): Repository[] {
  if (options.workspaceId === undefined) {
    return db
      .prepare<[], RepositoryRow>(`SELECT * FROM repositories ORDER BY slug`)
      .all()
      .map(toRepository);
  }
  return db
    .prepare<[string], RepositoryRow>(
      `SELECT r.* FROM repositories r
         JOIN workspace_repositories wr ON wr.repository_id = r.id
        WHERE wr.workspace_id = ?
        ORDER BY r.slug`,
    )
    .all(options.workspaceId)
    .map(toRepository);
}

export function listWorkspacesForRepository(
  db: Db,
  repositoryId: string,
): Array<{ slug: string; name: string; role?: string }> {
  return db
    .prepare<[string], { slug: string; name: string; role: string | null }>(
      `SELECT w.slug, w.name, wr.role
         FROM workspaces w
         JOIN workspace_repositories wr ON wr.workspace_id = w.id
        WHERE wr.repository_id = ?
        ORDER BY w.slug`,
    )
    .all(repositoryId)
    .map((row) => ({
      slug: row.slug,
      name: row.name,
      ...(row.role === null ? {} : { role: row.role }),
    }));
}

/** Repository ids that share at least one workspace with `repositoryId`. */
export function repositoriesSharingWorkspace(db: Db, repositoryId: string): Set<string> {
  const rows = db
    .prepare<[string], { repository_id: string }>(
      `SELECT DISTINCT other.repository_id
         FROM workspace_repositories mine
         JOIN workspace_repositories other ON other.workspace_id = mine.workspace_id
        WHERE mine.repository_id = ? AND other.repository_id <> mine.repository_id`,
    )
    .all(repositoryId);
  return new Set(rows.map((row) => row.repository_id));
}

export function removeRepository(db: Db, ref: string): Repository {
  const repository = requireRepository(db, ref);
  db.transaction(() => {
    db.prepare(`DELETE FROM repositories WHERE id = ?`).run(repository.id);
    removeCatalogEntityFromIndex(db, repository.id);
  })();
  return repository;
}

/** Whether the repository directory is still present on disk. Surfaced by `wctx repo list`. */
export function repositoryExistsOnDisk(repository: Repository): boolean {
  return existsSync(repository.path);
}
