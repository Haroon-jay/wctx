import { z } from 'zod';
import { isValidSlug } from '../shared/ids.js';

/**
 * Catalog domain types and their Zod schemas.
 *
 * The schemas are the single source of truth for validation: the CLI, the MCP tools, and the
 * demo scripts all parse through them, so an invalid slug or relation type is rejected in exactly
 * one place with exactly one message.
 */

export const SlugSchema = z.string().min(1).max(64).refine(isValidSlug, {
  message:
    'must be lowercase letters, digits, and single hyphens, starting and ending alphanumeric',
});

export const REPOSITORY_TYPES = ['frontend', 'sdk', 'service', 'library', 'wasm', 'other'] as const;
export const RepositoryTypeSchema = z.enum(REPOSITORY_TYPES);
export type RepositoryType = z.infer<typeof RepositoryTypeSchema>;

export const RELATION_TYPES = [
  'uses',
  'depends_on',
  'calls',
  'imports',
  'consumes_api',
  'provides_api',
  'shares_schema_with',
  'related',
] as const;
export const RelationTypeSchema = z.enum(RELATION_TYPES);
export type RelationType = z.infer<typeof RelationTypeSchema>;

export interface Workspace {
  id: string;
  slug: string;
  name: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Repository {
  id: string;
  slug: string;
  name: string;
  path: string;
  gitRemote?: string;
  defaultBranch?: string;
  repositoryType: RepositoryType;
  description?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceRepository {
  workspaceId: string;
  repositoryId: string;
  role?: string;
}

export interface RepositoryRelation {
  id: string;
  sourceRepositoryId: string;
  targetRepositoryId: string;
  type: RelationType;
  evidence?: string;
  createdAt: string;
}

/** A relation joined to slugs, which is what every human- and agent-facing surface wants. */
export interface RelationView extends RepositoryRelation {
  sourceSlug: string;
  targetSlug: string;
}

/**
 * A repository reached by traversing relations, with the path that got us there.
 *
 * `direction` is from the perspective of the origin repository: `outgoing` means the origin
 * declares the relation ("docs-ui uses uploadSdk" seen from docs-ui), `incoming` means something
 * else declares it about the origin (the same edge seen from uploadSdk). Both matter for retrieval;
 * only the wording of the reason differs.
 */
export interface RelatedRepository {
  repository: Repository;
  depth: number;
  direction: 'outgoing' | 'incoming' | 'mixed';
  /** Relation types on the first hop, used to explain the match. */
  viaTypes: RelationType[];
}

export const CreateWorkspaceInput = z.object({
  slug: SlugSchema,
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
});
export type CreateWorkspaceInput = z.infer<typeof CreateWorkspaceInput>;

export const AddRepositoryInput = z.object({
  path: z.string().min(1),
  slug: SlugSchema.optional(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  type: RepositoryTypeSchema.optional(),
  workspace: SlugSchema.optional(),
  role: z.string().max(64).optional(),
  /** Allow registering a directory that is not a git repository (provenance will be limited). */
  allowNonGit: z.boolean().default(false),
});
export type AddRepositoryInput = z.infer<typeof AddRepositoryInput>;

export const AddRelationInput = z.object({
  source: z.string().min(1),
  target: z.string().min(1),
  type: RelationTypeSchema,
  evidence: z.string().max(2000).optional(),
});
export type AddRelationInput = z.infer<typeof AddRelationInput>;
