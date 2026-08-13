/**
 * Row types and row→domain mappers.
 *
 * SQLite gives us snake_case columns and `null`; the domain layer uses camelCase and `undefined`.
 * Keeping the conversion in one file means the rest of the code never sees a `null`.
 */
import type {
  Repository,
  RepositoryRelation,
  RepositoryType,
  RelationType,
  Workspace,
} from '../../catalog/types.js';

export const optional = <T>(value: T | null | undefined): T | undefined =>
  value === null || value === undefined ? undefined : value;

export interface WorkspaceRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
}

export function toWorkspace(row: WorkspaceRow): Workspace {
  const workspace: Workspace = {
    id: row.id,
    slug: row.slug,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  const description = optional(row.description);
  if (description !== undefined) workspace.description = description;
  return workspace;
}

export interface RepositoryRow {
  id: string;
  slug: string;
  name: string;
  canonical_path: string;
  git_remote: string | null;
  default_branch: string | null;
  repository_type: string;
  description: string | null;
  created_at: string;
  updated_at: string;
}

export function toRepository(row: RepositoryRow): Repository {
  const repository: Repository = {
    id: row.id,
    slug: row.slug,
    name: row.name,
    path: row.canonical_path,
    repositoryType: row.repository_type as RepositoryType,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  const remote = optional(row.git_remote);
  if (remote !== undefined) repository.gitRemote = remote;
  const branch = optional(row.default_branch);
  if (branch !== undefined) repository.defaultBranch = branch;
  const description = optional(row.description);
  if (description !== undefined) repository.description = description;
  return repository;
}

export interface RelationRow {
  id: string;
  source_repository_id: string;
  target_repository_id: string;
  type: string;
  evidence: string | null;
  created_at: string;
}

export function toRelation(row: RelationRow): RepositoryRelation {
  const relation: RepositoryRelation = {
    id: row.id,
    sourceRepositoryId: row.source_repository_id,
    targetRepositoryId: row.target_repository_id,
    type: row.type as RelationType,
    createdAt: row.created_at,
  };
  const evidence = optional(row.evidence);
  if (evidence !== undefined) relation.evidence = evidence;
  return relation;
}
