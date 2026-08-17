import { z } from 'zod';

/**
 * Evidence schemas.
 *
 * These are shared by the CLI, the MCP `finalize_session` write tool, and the fixture extractor, so
 * a field is validated in exactly one place with one message. The MCP tool in particular must
 * validate every field: it is the one write path an agent can reach.
 */

export const EVIDENCE_KINDS = [
  'finding',
  'decision',
  'change',
  'unresolved_question',
  'known_issue',
  'architecture',
  'constraint',
] as const;
export const EvidenceKindSchema = z.enum(EVIDENCE_KINDS);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

export const EVIDENCE_STATUSES = ['active', 'stale', 'disputed', 'superseded'] as const;
export const EvidenceStatusSchema = z.enum(EVIDENCE_STATUSES);
export type EvidenceStatus = z.infer<typeof EvidenceStatusSchema>;

export const FILE_RELATIONS = ['read', 'modified', 'created', 'deleted', 'mentioned'] as const;
export const FileRelationSchema = z.enum(FILE_RELATIONS);
export type FileRelation = z.infer<typeof FileRelationSchema>;

export const FileReferenceInput = z.object({
  /** Absolute, or relative to the referenced repository. */
  path: z.string().min(1).max(500),
  /** Function, class, or constant name. Symbols carry more retrieval weight than paths. */
  symbol: z.string().min(1).max(200).optional(),
  lineStart: z.number().int().min(1).optional(),
  lineEnd: z.number().int().min(1).optional(),
  relation: FileRelationSchema.default('mentioned'),
  /** Repository slug, id, or path, when the file is not in the evidence's repository. */
  repository: z.string().min(1).optional(),
});
export type FileReferenceInput = z.infer<typeof FileReferenceInput>;

export const EvidenceInput = z.object({
  kind: EvidenceKindSchema.default('finding'),
  title: z.string().min(3).max(300),
  body: z.string().min(1).max(20_000),
  /**
   * Calibrated 0–1. Optional on purpose: a missing confidence is honest, while a default of 1.0
   * would silently assert certainty the source never claimed.
   */
  confidence: z.number().min(0).max(1).optional(),
  /**
   * The repository the evidence is *about*, which is frequently not the repository the session ran
   * in. Slug, id, or path. Defaults to the session's primary repository.
   */
  repository: z.string().min(1).optional(),
  status: EvidenceStatusSchema.default('active'),
  /** Commit the claim was true at. Defaults to the session's start commit. */
  sourceCommit: z.string().min(4).max(40).optional(),
  files: z.array(FileReferenceInput).max(50).default([]),
  reviewed: z.boolean().default(false),
});
export type EvidenceInput = z.infer<typeof EvidenceInput>;

/**
 * `finalize_session` payload.
 *
 * The kind-specific arrays exist because they are how an agent naturally thinks about the end of a
 * session ("here is what I found, here is what I decided, here is what I could not resolve"), and
 * because they let the tool fill in the right `kind` without asking the agent to remember the
 * enum. They are all normalized into the one evidence table.
 */
export const FinalizeSessionInput = z.object({
  /**
   * Optional so an agent can record findings without knowing any id: the capture path falls back to
   * the ambient session (`CHIRP_SESSION_ID`). May also be a harness or orchestrator session id that
   * has not been imported yet — it is imported on demand.
   */
  sessionId: z.string().min(1).optional(),
  summary: z.string().min(1).max(5000),
  findings: z
    .array(
      EvidenceInput.omit({ kind: true }).extend({ kind: EvidenceKindSchema.default('finding') }),
    )
    .max(50)
    .default([]),
  decisions: z
    .array(EvidenceInput.omit({ kind: true }))
    .max(50)
    .default([]),
  unresolvedQuestions: z
    .array(EvidenceInput.omit({ kind: true }))
    .max(50)
    .default([]),
  constraints: z
    .array(EvidenceInput.omit({ kind: true }))
    .max(50)
    .default([]),
  /** Mark the session processed. Set false to keep it open for more evidence. */
  markProcessed: z.boolean().default(true),
});
export type FinalizeSessionInput = z.infer<typeof FinalizeSessionInput>;

export const EVIDENCE_RELATION_TYPES = [
  'supports',
  'contradicts',
  'supersedes',
  'extends',
  'related',
] as const;
export const EvidenceRelationTypeSchema = z.enum(EVIDENCE_RELATION_TYPES);
export type EvidenceRelationType = z.infer<typeof EvidenceRelationTypeSchema>;

export const FRESHNESS_STATUSES = ['current', 'possibly_stale', 'stale', 'unknown'] as const;
export const FreshnessStatusSchema = z.enum(FRESHNESS_STATUSES);
export type FreshnessStatus = z.infer<typeof FreshnessStatusSchema>;

/** Stored evidence, as returned by every read path. */
export interface EvidenceItem {
  id: string;
  sessionId: string;
  sessionTitle?: string;
  sessionSource?: string;
  workspaceId?: string;
  workspaceSlug?: string;
  repositoryId?: string;
  repositorySlug?: string;
  kind: EvidenceKind;
  title: string;
  body: string;
  confidence?: number;
  status: 'active' | 'stale' | 'disputed' | 'superseded';
  sourceCommit?: string;
  extractor?: string;
  reviewed: boolean;
  createdAt: string;
  updatedAt: string;
  files: StoredFileReference[];
  freshness?: {
    status: FreshnessStatus;
    checkedAt: string;
    explanation?: string;
  };
}

export interface StoredFileReference {
  id: string;
  path: string;
  symbol?: string;
  lineStart?: number;
  lineEnd?: number;
  relation: FileRelation;
  repositorySlug?: string;
}
