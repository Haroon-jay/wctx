import type { Config } from '../config/index.js';
import type { Db } from '../db/connection.js';
import {
  findRepositoryForPath,
  getRepositoryById,
  getRepositoryBySlug,
  listWorkspacesForRepository,
  repositoriesSharingWorkspace,
} from '../catalog/repositories.js';
import { relatedRepositoryMap } from '../catalog/relations.js';
import { findRepositoryRoot } from '../git/repository.js';
import { getWorkspaceBySlug, requireWorkspace } from '../catalog/workspaces.js';
import { listEvidence, listFileReferences } from '../evidence/store.js';
import type { EvidenceItem, EvidenceKind, FreshnessStatus } from '../evidence/schema.js';
import type { Repository } from '../catalog/types.js';
import {
  normalizeRelevance,
  scoreEvidence,
  type ScoredEvidence,
  type ScoringContext,
} from './ranking.js';
import { queryTerms, toMatchQuery } from './query.js';
import { verifyEvidenceFreshness } from '../evidence/freshness.js';

/**
 * Cross-repository evidence retrieval.
 *
 * Two stages, deliberately separated:
 *
 * 1. **Candidate generation** — SQLite FTS5 over evidence titles, bodies, file paths, symbols, and
 *    catalog context. Cheap, and it decides *what could be relevant*.
 * 2. **Ranking** — workspace topology, relation distance, file and symbol overlap, freshness,
 *    confidence, and recency decide *what is actually worth the agent's context window*, and
 *    produce the reasons that make a cross-repository hit trustworthy.
 *
 * Candidate generation intentionally over-fetches (a multiple of the requested limit) because the
 * structural signals routinely promote a result the text score alone would have buried.
 */

export interface SearchOptions {
  query: string;
  /** Repository the query is issued from: slug, id, or path. Drives every structural boost. */
  repository?: string;
  workspace?: string;
  /** Filesystem path to infer the repository from, e.g. an MCP client's cwd. */
  currentPath?: string;
  includeRelatedRepositories?: boolean;
  kinds?: EvidenceKind[];
  /** Include superseded and disputed items. Default false. */
  includeInactive?: boolean;
  /**
   * Session to exclude from results — normally the caller's own.
   *
   * Without this, an agent that records evidence and later searches in the same session retrieves
   * what it just wrote and can mistake it for independent corroboration from prior work. Evidence is
   * only useful as a *prior*, so the caller's own contribution is withheld.
   */
  excludeSessionId?: string;
  limit?: number;
  /** Multiplier for FTS candidates relative to `limit`. Exposed for the evaluation harness. */
  candidateFactor?: number;
  /** Overrides for the ranking weights, used by the evaluation to compare configurations. */
  weights?: Partial<Config['ranking']>;
  /** Prefix-match query tokens. Slightly better recall, slightly worse precision. */
  prefix?: boolean;
  /**
   * Verify freshness for this many top results before returning, overriding the configured default.
   *
   * Set to 0 by callers that must not touch git — the evaluation does this so its latency figures
   * measure retrieval rather than subprocess time.
   */
  verifyTopResults?: number;
  /**
   * Disables topology *filtering* (not ranking), so results from unrelated repositories are
   * allowed through.
   *
   * Exists for the evaluation's plain-FTS baseline: scoping is itself a topology feature, and
   * leaving it enabled would flatter the baseline and understate what the topology contributes.
   * Not exposed on the CLI or MCP surfaces.
   */
  disableScopeFilter?: boolean;
}

export interface SearchResult extends ScoredEvidence {
  /** Rank within the returned results, 1-based. */
  rank: number;
}

export interface SearchResponse {
  query: string;
  /**
   * Set when a path or repository was supplied but resolved to nothing registered.
   *
   * The dangerous failure is not an error, it is a plausible one: with no origin there is no scope
   * filter either, so search would rank the *entire* store and answer a question about one project
   * with confident-looking evidence from another. Callers must lead with this instead of the results.
   */
  unregistered?: {
    path: string;
    isGitRepository: boolean;
    gitRoot?: string;
    hint: string;
  };
  /** The FTS5 MATCH expression actually used, for debugging and evaluation. */
  matchQuery?: string;
  origin?: {
    repositorySlug?: string;
    workspaceSlugs: string[];
    relatedRepositories: Array<{ slug: string; depth: number; direction: string }>;
  };
  results: SearchResult[];
  /** Sessions whose title or summary matched but which contributed no evidence. */
  relatedSessions: Array<{ id: string; title: string; repositorySlug?: string; summary?: string }>;
  totalCandidates: number;
  tookMs: number;
}

interface CandidateRow {
  evidence_id: string;
  bm25: number;
}

export function search(db: Db, config: Config, options: SearchOptions): SearchResponse {
  const startedAt = performance.now();
  const limit = options.limit ?? config.retrieval.defaultLimit;
  const includeRelated =
    options.includeRelatedRepositories ?? config.retrieval.includeRelatedRepositories;
  const weights = { ...config.ranking, ...options.weights };

  // --- origin resolution ----------------------------------------------------
  const origin = resolveOrigin(db, options);
  const requestedPath = options.repository ?? options.currentPath;
  const unregistered =
    origin === undefined && requestedPath !== undefined
      ? describeUnregistered(requestedPath)
      : undefined;

  // A wrong-context answer is worse than no answer, so an unregistered path returns nothing at all
  // rather than whatever else happens to be in the store.
  if (unregistered !== undefined) {
    return {
      query: options.query,
      unregistered,
      results: [],
      relatedSessions: [],
      totalCandidates: 0,
      tookMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  }
  const originWorkspaceIds = new Set<string>();
  if (origin !== undefined) {
    for (const workspace of listWorkspacesForRepository(db, origin.id)) {
      const resolved = getWorkspaceBySlug(db, workspace.slug);
      if (resolved !== undefined) originWorkspaceIds.add(resolved.id);
    }
  }
  const scopeWorkspace =
    options.workspace === undefined ? undefined : requireWorkspace(db, options.workspace);
  if (scopeWorkspace !== undefined) originWorkspaceIds.add(scopeWorkspace.id);

  const related =
    origin === undefined || !includeRelated
      ? new Map<
          string,
          ReturnType<typeof relatedRepositoryMap> extends Map<string, infer T> ? T : never
        >()
      : relatedRepositoryMap(db, origin.id, config.retrieval.maxRelationDepth);
  const sharingWorkspace =
    origin === undefined ? new Set<string>() : repositoriesSharingWorkspace(db, origin.id);

  // --- candidate generation -------------------------------------------------
  const matchQuery = toMatchQuery(options.query, {
    operator: 'or',
    ...(options.prefix === true ? { prefix: true } : {}),
  });
  const candidateLimit = Math.max(limit * (options.candidateFactor ?? 6), 25);

  const rows: CandidateRow[] =
    matchQuery === undefined
      ? []
      : db
          .prepare<[string, number], CandidateRow>(
            `SELECT evidence_id, bm25(evidence_fts, 8.0, 3.0, 4.0, 6.0, 1.0) AS bm25
               FROM evidence_fts
              WHERE evidence_fts MATCH ?
              ORDER BY bm25
              LIMIT ?`,
          )
          .all(matchQuery, candidateLimit);

  // Column weights above: title 8, body 3, paths 4, symbols 6, context 1. A query naming a symbol
  // or a file should beat one that merely mentions the words somewhere in a long body.

  const relevanceByIndex = normalizeRelevance(rows.map((row) => row.bm25));

  // --- filtering ------------------------------------------------------------
  const context: ScoringContext = {
    weights,
    terms: queryTerms(options.query),
    originWorkspaceIds,
    related,
    sharingWorkspace,
    ...(origin === undefined
      ? {}
      : { originRepositoryId: origin.id, originRepositorySlug: origin.slug }),
  };

  const scored: ScoredEvidence[] = [];
  for (const [index, row] of rows.entries()) {
    const evidence = loadEvidence(db, row.evidence_id);
    if (evidence === undefined) continue;
    if (options.excludeSessionId !== undefined && evidence.sessionId === options.excludeSessionId) {
      continue;
    }
    if (
      options.disableScopeFilter !== true &&
      !passesFilters(evidence, options, {
        origin,
        includeRelated,
        related,
        originWorkspaceIds,
        sharingWorkspace,
        scopeWorkspaceId: scopeWorkspace?.id,
      })
    ) {
      continue;
    }
    scored.push(scoreEvidence({ evidence, relevance: relevanceByIndex[index] ?? 0 }, context));
  }

  scored.sort(
    (a, b) => b.score - a.score || a.evidence.createdAt.localeCompare(b.evidence.createdAt),
  );
  const results: SearchResult[] = scored
    .slice(0, limit)
    .map((item, index) => ({ ...item, rank: index + 1 }));

  // Fill in freshness for the results actually being returned. Ranking already happened, so this is
  // bounded by `verifyTopResults` rather than by the candidate set, and cached verdicts make repeat
  // searches free.
  const toVerify = options.verifyTopResults ?? config.retrieval.verifyTopResults;
  if (toVerify > 0) {
    for (const result of results.slice(0, toVerify)) {
      if (result.evidence.freshness !== undefined) continue;
      try {
        const verdict = verifyEvidenceFreshness(db, result.evidence.id);
        result.evidence.freshness = {
          status: verdict.status,
          checkedAt: verdict.checkedAt,
          ...(verdict.explanation === '' ? {} : { explanation: verdict.explanation }),
        };
      } catch {
        // A failed verification must never fail the search: the result is still useful, and its
        // freshness simply stays unchecked.
      }
    }
  }

  // --- sessions with no matching evidence ----------------------------------
  // A session may be relevant even when nobody has recorded structured evidence from it yet. These
  // are reported separately rather than mixed into the ranked evidence, so the two never blur.
  const evidenceSessionIds = new Set(results.map((result) => result.evidence.sessionId));
  const relatedSessions =
    matchQuery === undefined
      ? []
      : db
          .prepare<
            [string, number],
            { id: string; title: string; summary: string | null; repository_slug: string | null }
          >(
            `SELECT s.id, s.title, s.summary, r.slug AS repository_slug
               FROM sessions_fts fts
               JOIN sessions s ON s.id = fts.session_id
               LEFT JOIN repositories r ON r.id = s.primary_repository_id
              WHERE sessions_fts MATCH ?
              ORDER BY rank
              LIMIT ?`,
          )
          .all(matchQuery, 5)
          .filter((row) => row.id !== options.excludeSessionId && !evidenceSessionIds.has(row.id))
          .map((row) => ({
            id: row.id,
            title: row.title,
            ...(row.repository_slug === null ? {} : { repositorySlug: row.repository_slug }),
            ...(row.summary === null ? {} : { summary: row.summary }),
          }));

  const response: SearchResponse = {
    query: options.query,
    results,
    relatedSessions,
    totalCandidates: rows.length,
    tookMs: Math.round((performance.now() - startedAt) * 100) / 100,
  };
  if (matchQuery !== undefined) response.matchQuery = matchQuery;
  if (origin !== undefined || originWorkspaceIds.size > 0) {
    response.origin = {
      ...(origin === undefined ? {} : { repositorySlug: origin.slug }),
      workspaceSlugs: [...originWorkspaceIds]
        .map(
          (id) =>
            db
              .prepare<[string], { slug: string }>(`SELECT slug FROM workspaces WHERE id = ?`)
              .get(id)?.slug,
        )
        .filter((slug): slug is string => slug !== undefined),
      relatedRepositories: [...related.values()].map((item) => ({
        slug: item.repository.slug,
        depth: item.depth,
        direction: item.direction,
      })),
    };
  }
  return response;
}

/** Explains an unresolved path, including the command that would fix it. */
function describeUnregistered(requestedPath: string): NonNullable<SearchResponse['unregistered']> {
  const root = findRepositoryRoot(requestedPath);
  if (root === undefined) {
    return {
      path: requestedPath,
      isGitRepository: false,
      hint:
        `"${requestedPath}" is not inside a git repository known to wctx, so there is no workspace ` +
        'to search. Register one with `wctx repo add <path> --workspace <slug>`.',
    };
  }
  return {
    path: requestedPath,
    isGitRepository: true,
    gitRoot: root,
    hint:
      `Unregistered repository: ${root} is a git repository but is not registered with wctx, so ` +
      'there is no workspace to search and no prior evidence to draw on. Run `wctx repo add . ' +
      '--workspace <slug>` in it first. Answering from another workspace would be misleading, so ' +
      'nothing was returned.',
  };
}

function resolveOrigin(db: Db, options: SearchOptions): Repository | undefined {
  if (options.repository !== undefined) {
    return (
      getRepositoryBySlug(db, options.repository) ??
      getRepositoryById(db, options.repository) ??
      findRepositoryForPath(db, options.repository)
    );
  }
  if (options.currentPath !== undefined) return findRepositoryForPath(db, options.currentPath);
  return undefined;
}

interface FilterContext {
  origin?: Repository;
  includeRelated: boolean;
  related: Map<string, unknown>;
  originWorkspaceIds: Set<string>;
  sharingWorkspace: Set<string>;
  scopeWorkspaceId?: string;
}

/**
 * Decides whether a candidate is in scope.
 *
 * Scope is a filter; relevance is a score. The distinction matters: with `includeRelated` off, an
 * item from an unrelated repository is *excluded* rather than merely ranked low, because the caller
 * asked a narrower question.
 */
function passesFilters(
  evidence: EvidenceItem,
  options: SearchOptions,
  context: FilterContext,
): boolean {
  if (
    options.includeInactive !== true &&
    (evidence.status === 'superseded' || evidence.status === 'disputed')
  ) {
    return false;
  }
  if (
    options.kinds !== undefined &&
    options.kinds.length > 0 &&
    !options.kinds.includes(evidence.kind)
  ) {
    return false;
  }
  if (context.scopeWorkspaceId !== undefined && evidence.workspaceId !== context.scopeWorkspaceId) {
    return false;
  }

  if (context.origin === undefined) return true;

  const repositoryId = evidence.repositoryId;
  if (repositoryId === context.origin.id) return true;

  if (!context.includeRelated) {
    // Narrow mode: only this repository, or workspace-level evidence with no repository of its own.
    return repositoryId === undefined && evidence.workspaceId !== undefined
      ? context.originWorkspaceIds.has(evidence.workspaceId)
      : false;
  }

  if (repositoryId !== undefined) {
    if (context.related.has(repositoryId)) return true;
    if (context.sharingWorkspace.has(repositoryId)) return true;
    // A repository outside the origin's topology is out of scope — this is what keeps an unrelated
    // project's evidence from leaking into an agent's context.
    return false;
  }

  return evidence.workspaceId !== undefined && context.originWorkspaceIds.has(evidence.workspaceId);
}

/** Loads one evidence item with its file references and cached freshness. */
function loadEvidence(db: Db, evidenceId: string): EvidenceItem | undefined {
  const row = db
    .prepare<
      [string],
      {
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
    >(
      `SELECT e.*,
              s.title  AS session_title,
              s.source AS session_source,
              COALESCE(e.workspace_id, s.workspace_id) AS workspace_id,
              w.slug   AS workspace_slug,
              r.slug   AS repository_slug,
              f.status      AS freshness_status,
              f.checked_at  AS freshness_checked_at,
              f.explanation AS freshness_explanation
         FROM evidence_items e
         LEFT JOIN sessions s         ON s.id = e.session_id
         LEFT JOIN repositories r     ON r.id = e.repository_id
         LEFT JOIN workspaces w       ON w.id = COALESCE(e.workspace_id, s.workspace_id)
         LEFT JOIN freshness_checks f ON f.evidence_id = e.id
        WHERE e.id = ?`,
    )
    .get(evidenceId);

  if (row === undefined) return undefined;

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

/**
 * Evidence highlights for a workspace overview: the most useful active items without a query.
 * Ordered by kind priority then recency, because "what should I know about this workspace" is
 * answered by decisions and constraints before passing findings.
 */
export function highlights(
  db: Db,
  workspaceId: string,
  limits: { findings?: number; decisions?: number; questions?: number } = {},
): { findings: EvidenceItem[]; decisions: EvidenceItem[]; questions: EvidenceItem[] } {
  return {
    decisions: listEvidence(db, {
      workspaceId,
      kinds: ['decision', 'constraint', 'architecture'],
      status: 'active',
      limit: limits.decisions ?? 5,
    }),
    findings: listEvidence(db, {
      workspaceId,
      kinds: ['finding', 'known_issue'],
      status: 'active',
      limit: limits.findings ?? 5,
    }),
    questions: listEvidence(db, {
      workspaceId,
      kinds: ['unresolved_question'],
      status: 'active',
      limit: limits.questions ?? 3,
    }),
  };
}
