import type { RankingWeights } from '../config/index.js';
import type { RelatedRepository } from '../catalog/types.js';
import type { EvidenceItem, FreshnessStatus } from '../evidence/schema.js';
import { daysBetween, nowIso } from '../shared/time.js';

/**
 * Scoring.
 *
 * A cross-repository hit is *surprising*: the agent asked from repository B and got something
 * discovered in repository A. So the scorer has two jobs of equal importance — order the results,
 * and be able to say why each one is there. Every contribution therefore produces both a number
 * and a human-readable reason, and no weight is hard-coded (they all live in
 * `config.ranking`, see docs/decisions/0002-fts-before-embeddings.md).
 *
 *   score = fts_relevance
 *         + same_repository | direct_relation | indirect_relation | same_workspace
 *         + file_overlap + symbol_overlap
 *         + freshness + confidence + recency + kind
 */

export interface ScoringContext {
  weights: RankingWeights;
  /** Lowercased query terms, used for file and symbol overlap. */
  terms: string[];
  /** The repository the query was issued from, if any. */
  originRepositoryId?: string;
  originRepositorySlug?: string;
  /** Workspaces the origin repository belongs to. */
  originWorkspaceIds: Set<string>;
  /** Repository id → how it relates to the origin. */
  related: Map<string, RelatedRepository>;
  /** Repository ids sharing a workspace with the origin. */
  sharingWorkspace: Set<string>;
  now?: string;
}

export interface ScoredEvidence {
  evidence: EvidenceItem;
  score: number;
  reasons: string[];
  /** Per-signal contributions, for evaluation and debugging. */
  components: Record<string, number>;
}

const RELATION_PHRASES: Record<string, string> = {
  uses: 'uses',
  depends_on: 'depends on',
  calls: 'calls',
  imports: 'imports',
  consumes_api: 'consumes the API of',
  provides_api: 'provides an API to',
  shares_schema_with: 'shares a schema with',
  related: 'is related to',
};

/**
 * Describes a relation hop from the origin's point of view.
 *
 * `outgoing` means the origin declared the relation ("uploadSdk calls storage-api" seen from
 * uploadSdk), so the other repository is a dependency. `incoming` means something else declared it
 * about the origin, so the other repository is a consumer. Both are useful; only the wording
 * differs, and getting the wording right is what makes the result legible.
 */
function describeRelation(related: RelatedRepository, originSlug: string | undefined): string {
  const other = related.repository.slug;
  const via = related.viaTypes.map((type) => RELATION_PHRASES[type] ?? type).join('/');

  if (related.depth === 1) {
    if (related.direction === 'incoming') {
      return via === ''
        ? `${other} is directly related to ${originSlug ?? 'this repository'}`
        : `${other} ${via} ${originSlug ?? 'this repository'} (direct consumer)`;
    }
    if (related.direction === 'outgoing') {
      return via === ''
        ? `${other} is directly related to ${originSlug ?? 'this repository'}`
        : `${originSlug ?? 'this repository'} ${via} ${other} (direct dependency)`;
    }
    return `${other} and ${originSlug ?? 'this repository'} relate to each other directly`;
  }
  return `${other} is ${related.depth} relation hops from ${originSlug ?? 'this repository'}`;
}

const FRESHNESS_PHRASES: Record<FreshnessStatus, string> = {
  current: 'referenced files unchanged since the source commit',
  possibly_stale: 'referenced files changed since the source commit — verify before acting',
  stale: 'referenced files were deleted or heavily changed since the source commit',
  unknown: 'freshness unknown (source commit or repository unavailable)',
};

/** Matches a query term against a path: full path, basename, and stem all count. */
function pathMatches(path: string, terms: string[]): string | undefined {
  const lower = path.toLowerCase();
  const basename = lower.split('/').pop() ?? lower;
  const stem = basename.replace(/\.[^.]+$/, '');
  for (const term of terms) {
    if (term.length < 3) continue;
    if (lower.includes(term) || basename === term || stem === term) return path;
  }
  return undefined;
}

/**
 * Matches a query term against a symbol.
 *
 * Symbols are matched case-insensitively and also against a de-camel-cased form, so
 * `uploadDocument` is found by `upload document` and by `uploaddocument`.
 */
function symbolMatches(symbol: string, terms: string[]): string | undefined {
  const lower = symbol.toLowerCase();
  const words = symbol
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 2);

  for (const term of terms) {
    if (term.length < 3) continue;
    if (lower === term || lower.includes(term) || term.includes(lower)) return symbol;
    if (words.includes(term)) return symbol;
  }
  return undefined;
}

export interface FtsCandidate {
  evidence: EvidenceItem;
  /** Normalized text relevance in [0, 1]; 1 is the best match in this result set. */
  relevance: number;
}

export function scoreEvidence(candidate: FtsCandidate, context: ScoringContext): ScoredEvidence {
  const { weights, terms } = context;
  const components: Record<string, number> = {};
  const reasons: string[] = [];

  const addComponent = (name: string, value: number, reason?: string): void => {
    if (value === 0) return;
    components[name] = (components[name] ?? 0) + value;
    if (reason !== undefined) reasons.push(reason);
  };

  const { evidence } = candidate;

  // --- text relevance ------------------------------------------------------
  addComponent('fts', candidate.relevance * weights.ftsRelevance, 'matches the query text');

  // --- topology ------------------------------------------------------------
  // These are mutually exclusive and checked most-specific first: an item is either in the
  // repository you asked from, or in a related one, or merely in the same workspace. Stacking them
  // would triple-count one fact.
  const repositoryId = evidence.repositoryId;
  if (repositoryId !== undefined && repositoryId === context.originRepositoryId) {
    addComponent('sameRepository', weights.sameRepository, 'same repository');
  } else if (repositoryId !== undefined && context.related.has(repositoryId)) {
    const related = context.related.get(repositoryId);
    if (related !== undefined) {
      const isDirect = related.depth === 1;
      addComponent(
        isDirect ? 'directRelation' : 'indirectRelation',
        isDirect ? weights.directRelation : weights.indirectRelation,
        describeRelation(related, context.originRepositorySlug),
      );
    }
  } else if (
    evidence.workspaceId !== undefined &&
    context.originWorkspaceIds.has(evidence.workspaceId)
  ) {
    addComponent(
      'sameWorkspace',
      weights.sameWorkspace,
      `same workspace${evidence.workspaceSlug === undefined ? '' : ` (${evidence.workspaceSlug})`}`,
    );
  } else if (repositoryId !== undefined && context.sharingWorkspace.has(repositoryId)) {
    addComponent('sameWorkspace', weights.sameWorkspace, 'shares a workspace with this repository');
  }

  // --- file and symbol overlap --------------------------------------------
  // A shared symbol is the strongest signal available without embeddings: it means the prior
  // session looked at the same code the query names.
  const matchedSymbols = new Set<string>();
  const matchedPaths = new Set<string>();
  for (const file of evidence.files) {
    if (file.symbol !== undefined) {
      const symbol = symbolMatches(file.symbol, terms);
      if (symbol !== undefined) matchedSymbols.add(symbol);
    }
    const path = pathMatches(file.path, terms);
    if (path !== undefined) matchedPaths.add(path);
  }

  if (matchedSymbols.size > 0) {
    addComponent(
      'symbolOverlap',
      weights.symbolOverlap,
      `matches symbol ${[...matchedSymbols].slice(0, 3).join(', ')}`,
    );
  }
  if (matchedPaths.size > 0) {
    addComponent(
      'fileOverlap',
      weights.fileOverlap,
      `references ${[...matchedPaths].slice(0, 2).join(', ')}`,
    );
  }

  // --- trust signals ------------------------------------------------------
  const freshness = evidence.freshness?.status;
  if (freshness === 'current') {
    addComponent('freshness', weights.freshnessCurrent, FRESHNESS_PHRASES.current);
  } else if (freshness === 'possibly_stale') {
    addComponent('freshness', weights.freshnessPossiblyStale, FRESHNESS_PHRASES.possibly_stale);
  } else if (freshness === 'stale') {
    addComponent('freshness', weights.freshnessStale, FRESHNESS_PHRASES.stale);
  }

  if (evidence.confidence !== undefined) {
    // Centred on 0.5 so a low-confidence claim is penalised rather than merely un-boosted.
    addComponent(
      'confidence',
      (evidence.confidence - 0.5) * 2 * weights.confidence,
      evidence.confidence >= 0.8
        ? `high stated confidence (${evidence.confidence.toFixed(2)})`
        : evidence.confidence <= 0.4
          ? `low stated confidence (${evidence.confidence.toFixed(2)})`
          : undefined,
    );
  }

  // Exponential decay: older evidence is not wrong, just less likely to describe today's code.
  const ageDays = daysBetween(evidence.createdAt, context.now ?? nowIso());
  const decay = Math.pow(0.5, ageDays / Math.max(1, weights.recencyHalfLifeDays));
  addComponent('recency', decay * weights.recency);

  const kindBoost = weights.kindBoost[evidence.kind] ?? 0;
  addComponent('kind', kindBoost);

  if (evidence.status === 'superseded') {
    // Superseded evidence stays retrievable but must not outrank its replacement.
    addComponent('superseded', -0.5, 'superseded by newer evidence');
  } else if (evidence.status === 'disputed') {
    addComponent('disputed', -0.15, 'disputed');
  }

  const score = Object.values(components).reduce((sum, value) => sum + value, 0);
  return { evidence, score, reasons, components };
}

/**
 * Converts FTS5 bm25 output into a relevance value in [0, 1].
 *
 * bm25() returns negative numbers where more negative is a better match, which is neither
 * intuitive nor comparable with the additive boosts. Normalizing against the best score in the
 * result set makes the top text match 1.0 and keeps the ordering. Scores are therefore comparable
 * within a query but not across queries — which is all ranking needs.
 */
export function normalizeRelevance(bm25Scores: number[]): number[] {
  const magnitudes = bm25Scores.map((score) => Math.abs(score));
  const max = Math.max(...magnitudes, 0);
  if (max === 0) return bm25Scores.map(() => 1);
  return magnitudes.map((magnitude) => magnitude / max);
}
