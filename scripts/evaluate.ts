#!/usr/bin/env tsx
/**
 * `pnpm eval` — retrieval and freshness evaluation.
 *
 * Answers one question honestly: **does the workspace topology actually improve retrieval, or is
 * plain full-text search just as good?** Three ranking configurations are run over the same corpus
 * and the same queries, and the numbers are whatever they are.
 *
 * Methodology notes that matter for reading the output:
 * - The corpus is synthetic and small (see tests/fixtures/eval-corpus.json). Absolute numbers say
 *   little; the *difference between configurations* is the useful signal.
 * - Queries and their expected evidence were written before any weight was tuned.
 * - "fts-only" also disables the scope filter, because scoping is itself a topology feature. Leaving
 *   it on would flatter the baseline and understate what the topology contributes.
 * - Latency is measured warm (the database is already open, the page cache is warm) on the machine
 *   printed in the header. It is a floor, not a benchmark.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, platform, release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { addRelation } from '../src/catalog/relations.js';
import { addRepository } from '../src/catalog/repositories.js';
import { createWorkspace } from '../src/catalog/workspaces.js';
import type { Config } from '../src/config/index.js';
import { openContext, type Context } from '../src/db/connection.js';
import { verifyEvidenceFreshness } from '../src/evidence/freshness.js';
import { finalizeSession, listEvidence, relateEvidence } from '../src/evidence/store.js';
import { importSession } from '../src/sessions/store.js';
import { search, type SearchOptions } from '../src/retrieval/search.js';
import { toCompactResults } from '../src/retrieval/format.js';
import { createDemoRepositories, git } from './lib/demo-repos.js';

const here = dirname(fileURLToPath(import.meta.url));
const CORPUS_PATH = join(here, '..', 'tests', 'fixtures', 'eval-corpus.json');
const EVAL_ROOT = process.env.WCTX_EVAL_ROOT ?? '/tmp/workspace-evidence-eval';
const RESULTS_PATH = join(here, '..', 'docs', 'evaluation-results.json');

interface CorpusEvidence {
  key: string;
  kind: string;
  repository: string;
  confidence: number;
  title: string;
  body: string;
  files: Array<{ path: string; symbol?: string; lineStart?: number; relation?: string }>;
}

interface CorpusSession {
  key: string;
  repository: string;
  title: string;
  summary: string;
  daysAgo: number;
  evidence: CorpusEvidence[];
}

interface Corpus {
  sessions: CorpusSession[];
  staleTargets: Array<{ repository: string; path: string; expectStale: string[] }>;
  conflicts: Array<[string, string]>;
  queries: Array<{ query: string; from: string; expected: string[]; note: string }>;
  distractors: {
    workspace: string;
    repository: string;
    sessions: Array<{
      key: string;
      title: string;
      summary: string;
      daysAgo: number;
      evidence: Array<Omit<CorpusEvidence, 'repository'>>;
    }>;
  };
}

/** Ranking configurations under test, from least to most structural. */
interface Configuration {
  id: string;
  label: string;
  description: string;
  weights: Partial<Config['ranking']>;
  /** Whether topology is allowed to *filter*, not just rank. */
  scope: boolean;
}

const ZERO_STRUCTURAL: Partial<Config['ranking']> = {
  sameRepository: 0,
  sameWorkspace: 0,
  directRelation: 0,
  indirectRelation: 0,
  fileOverlap: 0,
  symbolOverlap: 0,
  freshnessCurrent: 0,
  freshnessPossiblyStale: 0,
  freshnessStale: 0,
  confidence: 0,
  recency: 0,
  kindBoost: {},
};

const CONFIGURATIONS: Configuration[] = [
  {
    id: 'fts-only',
    label: 'A. plain FTS5',
    description: 'bm25 text relevance only; no topology, no filtering, no trust signals',
    weights: ZERO_STRUCTURAL,
    scope: false,
  },
  {
    id: 'fts-workspace',
    label: 'B. + workspace',
    description: 'adds same-repository and same-workspace boosts, and workspace scoping',
    weights: { ...ZERO_STRUCTURAL, sameRepository: 0.35, sameWorkspace: 0.25 },
    scope: true,
  },
  {
    id: 'full',
    label: 'C. + relations, files, symbols, trust',
    description:
      'the shipped configuration: relation distance, file and symbol overlap, freshness, confidence, recency, kind',
    weights: {},
    scope: true,
  },
];

interface QueryOutcome {
  query: string;
  from: string;
  expected: string[];
  top1: boolean;
  top5: boolean;
  reciprocalRank: number;
  repositoryCorrect: boolean;
  provenanceComplete: boolean;
  /** Results returned from the unrelated workspace: context pollution. */
  distractorHits: number;
  latencyMs: number;
  responseChars: number;
  returned: string[];
}

interface ConfigurationResult {
  id: string;
  label: string;
  description: string;
  queries: number;
  top1: number;
  top5: number;
  mrr: number;
  repositoryAttribution: number;
  provenanceComplete: number;
  /** Mean number of unrelated-workspace results per query. */
  distractorsPerQuery: number;
  medianLatencyMs: number;
  p95LatencyMs: number;
  medianResponseChars: number;
  outcomes: QueryOutcome[];
}

const median = (values: number[]): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
};

const percentile = (values: number[], fraction: number): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
};

const round = (value: number, places = 2): number => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

/** Builds the corpus into a fresh database and returns key → evidence id. */
function buildCorpus(
  context: Context,
  corpus: Corpus,
): { keyToId: Map<string, string>; distractorIds: Set<string> } {
  const repositories = createDemoRepositories({ fresh: true, root: EVAL_ROOT });

  createWorkspace(context.db, {
    slug: 'docs-platform',
    name: 'Docs Platform',
    description: 'Synthetic evaluation corpus',
  });
  for (const repository of repositories) {
    addRepository(context.db, {
      path: repository.path,
      workspace: 'docs-platform',
      type: repository.type,
      allowNonGit: false,
    });
  }
  addRelation(context.db, { source: 'docs-ui-demo', target: 'upload-sdk-demo', type: 'uses' });
  addRelation(context.db, { source: 'upload-sdk-demo', target: 'storage-api-demo', type: 'calls' });

  const keyToId = new Map<string, string>();
  const distractorIds = new Set<string>();

  // The distractor repository lives in its own workspace with no relation to the others. Its
  // evidence deliberately echoes the query wording, so it is exactly what an unscoped text search
  // will return and a topology-aware one must not.
  const distractorPath = join(EVAL_ROOT, corpus.distractors.repository);
  mkdirSync(join(distractorPath, 'src', 'ingest'), { recursive: true });
  writeFileSync(
    join(distractorPath, 'src/ingest/uploadEventBatch.ts'),
    'export async function uploadEventBatch() {\n  return { ok: true };\n}\n',
    'utf8',
  );
  git(['init', '--quiet', '--initial-branch=main'], distractorPath);
  git(['add', '-A'], distractorPath);
  git(['commit', '--quiet', '-m', 'feat: event ingest'], distractorPath);

  createWorkspace(context.db, {
    slug: corpus.distractors.workspace,
    name: 'Analytics Platform',
    description: 'Unrelated product, present to test that scoping actually scopes',
  });
  addRepository(context.db, {
    path: distractorPath,
    workspace: corpus.distractors.workspace,
    type: 'service',
    allowNonGit: false,
  });

  for (const session of corpus.distractors.sessions) {
    const imported = importSession(
      context.db,
      {
        source: 'manual',
        externalId: session.key,
        title: session.title,
        repositoryPath: distractorPath,
        messages: [{ id: `${session.key}-1`, role: 'user', text: session.title }],
        events: [],
        metadata: { evaluation: true, distractor: true },
      },
      { paths: context.paths, config: context.config, storeTranscript: false },
    );
    const created = finalizeSession(
      context.db,
      {
        sessionId: imported.session.id,
        summary: session.summary,
        findings: session.evidence
          .filter((item) => item.kind === 'finding')
          .map((item) => ({
            title: item.title,
            body: item.body,
            confidence: item.confidence,
            files: item.files,
          })),
        decisions: session.evidence
          .filter((item) => item.kind === 'decision')
          .map((item) => ({
            title: item.title,
            body: item.body,
            confidence: item.confidence,
            files: item.files,
          })),
        constraints: session.evidence
          .filter((item) => item.kind === 'constraint')
          .map((item) => ({
            title: item.title,
            body: item.body,
            confidence: item.confidence,
            files: item.files,
          })),
      },
      { extractor: 'evaluation-distractor' },
    );
    for (const item of created.created) distractorIds.add(item.id);
    for (const item of session.evidence) {
      const match = created.created.find((stored) => stored.title === item.title);
      if (match !== undefined) keyToId.set(item.key, match.id);
    }
  }

  for (const session of corpus.sessions) {
    const startedAt = new Date(Date.now() - session.daysAgo * 86_400_000).toISOString();
    const imported = importSession(
      context.db,
      {
        source: 'manual',
        externalId: session.key,
        title: session.title,
        repositoryPath: join(EVAL_ROOT, session.repository),
        startedAt,
        endedAt: startedAt,
        messages: [{ id: `${session.key}-1`, role: 'user', text: session.title }],
        events: [],
        metadata: { evaluation: true },
      },
      { paths: context.paths, config: context.config, storeTranscript: false },
    );

    const byKind = (kind: string) =>
      session.evidence
        .filter((item) => item.kind === kind)
        .map((item) => ({
          title: item.title,
          body: item.body,
          confidence: item.confidence,
          repository: item.repository,
          files: item.files.map((file) => ({
            path: file.path,
            ...(file.symbol === undefined ? {} : { symbol: file.symbol }),
            ...(file.lineStart === undefined ? {} : { lineStart: file.lineStart }),
            relation: file.relation ?? 'mentioned',
          })),
        }));

    const created = finalizeSession(
      context.db,
      {
        sessionId: imported.session.id,
        summary: session.summary,
        findings: [
          ...byKind('finding'),
          ...byKind('known_issue'),
          ...byKind('change'),
          ...byKind('architecture'),
        ],
        decisions: byKind('decision'),
        unresolvedQuestions: byKind('unresolved_question'),
        constraints: byKind('constraint'),
      },
      { extractor: 'evaluation-corpus' },
    );

    // Map corpus keys to stored ids by title, which is unique within the corpus.
    for (const item of session.evidence) {
      const match = created.created.find((stored) => stored.title === item.title);
      if (match !== undefined) keyToId.set(item.key, match.id);
    }
  }

  return { keyToId, distractorIds };
}

/** Edits the files the corpus marks as stale, then verifies every item. */
function applyStaleness(
  context: Context,
  corpus: Corpus,
  keyToId: Map<string, string>,
): { expected: number; detected: number; misclassified: string[] } {
  for (const target of corpus.staleTargets) {
    const repositoryPath = join(EVAL_ROOT, target.repository);
    const filePath = join(repositoryPath, target.path);
    writeFileSync(
      filePath,
      `// rewritten after the sessions were captured\nexport const rewritten = true;\n`,
      'utf8',
    );
    git(['add', '-A'], repositoryPath);
    git(['commit', '--quiet', '-m', `refactor: rewrite ${target.path}`], repositoryPath);
  }

  const expectedStale = new Set(corpus.staleTargets.flatMap((target) => target.expectStale));
  const misclassified: string[] = [];
  let detected = 0;

  for (const item of listEvidence(context.db, { limit: 200 })) {
    const result = verifyEvidenceFreshness(context.db, item.id);
    const key = [...keyToId.entries()].find(([, id]) => id === item.id)?.[0];
    if (key === undefined) continue;

    const shouldBeStale = expectedStale.has(key);
    const isStale = result.status === 'stale' || result.status === 'possibly_stale';
    if (shouldBeStale && isStale) detected += 1;
    if (shouldBeStale !== isStale) {
      misclassified.push(
        `${key}: expected ${shouldBeStale ? 'stale' : 'not stale'}, got ${result.status}`,
      );
    }
  }

  return { expected: expectedStale.size, detected, misclassified };
}

function runConfiguration(
  context: Context,
  corpus: Corpus,
  keyToId: Map<string, string>,
  distractorIds: Set<string>,
  configuration: Configuration,
): ConfigurationResult {
  const outcomes: QueryOutcome[] = [];
  // id → repository slug, computed once: the attribution metric asks whether the top result is
  // about the same repository as the expected item.
  const repositoryById = new Map(
    listEvidence(context.db, { limit: 500 }).map((item) => [item.id, item.repositorySlug]),
  );

  for (const entry of corpus.queries) {
    const expectedIds = entry.expected
      .map((key) => keyToId.get(key))
      .filter((id): id is string => id !== undefined);

    const options: SearchOptions = {
      query: entry.query,
      repository: entry.from,
      limit: 5,
      weights: configuration.weights,
      disableScopeFilter: !configuration.scope,
      // Inline freshness verification is a product feature but shells out to git, so it is disabled
      // here: these latency figures measure retrieval, not subprocess spawning. Freshness accuracy is
      // scored separately by applyStaleness.
      verifyTopResults: 0,
    };

    // Warm the query once so the measurement is not dominated by statement preparation.
    search(context.db, context.config, options);
    const startedAt = performance.now();
    const response = search(context.db, context.config, options);
    const latencyMs = performance.now() - startedAt;

    const returned = response.results.map((result) => result.evidence.id);
    const firstHit = returned.findIndex((id) => expectedIds.includes(id));
    const compact = toCompactResults(response, context.config.retrieval.excerptChars);

    outcomes.push({
      query: entry.query,
      from: entry.from,
      expected: entry.expected,
      top1: firstHit === 0,
      top5: firstHit >= 0 && firstHit < 5,
      reciprocalRank: firstHit >= 0 ? 1 / (firstHit + 1) : 0,
      // Repository attribution: is the top result about the same repository as an expected item?
      repositoryCorrect:
        response.results[0] !== undefined &&
        expectedIds.some(
          (expectedId) =>
            repositoryById.get(expectedId) !== undefined &&
            repositoryById.get(expectedId) ===
              repositoryById.get(response.results[0]?.evidence.id ?? ''),
        ),
      // Source attribution: every returned result must carry session, commit, and repository.
      provenanceComplete: compact.every(
        (result) =>
          result.source.sessionId !== undefined &&
          result.source.repository !== undefined &&
          result.source.commit !== undefined,
      ),
      distractorHits: returned.filter((id) => distractorIds.has(id)).length,
      latencyMs,
      responseChars: JSON.stringify(compact).length,
      returned,
    });
  }

  const count = outcomes.length;
  const rate = (predicate: (outcome: QueryOutcome) => boolean): number =>
    count === 0 ? 0 : round(outcomes.filter(predicate).length / count, 3);

  return {
    id: configuration.id,
    label: configuration.label,
    description: configuration.description,
    queries: count,
    top1: rate((outcome) => outcome.top1),
    top5: rate((outcome) => outcome.top5),
    mrr: round(
      outcomes.reduce((sum, outcome) => sum + outcome.reciprocalRank, 0) / Math.max(1, count),
      3,
    ),
    repositoryAttribution: rate((outcome) => outcome.repositoryCorrect),
    provenanceComplete: rate((outcome) => outcome.provenanceComplete),
    distractorsPerQuery: round(
      outcomes.reduce((sum, outcome) => sum + outcome.distractorHits, 0) / Math.max(1, count),
      2,
    ),
    medianLatencyMs: round(median(outcomes.map((outcome) => outcome.latencyMs))),
    p95LatencyMs: round(
      percentile(
        outcomes.map((outcome) => outcome.latencyMs),
        0.95,
      ),
    ),
    medianResponseChars: Math.round(median(outcomes.map((outcome) => outcome.responseChars))),
    outcomes,
  };
}

async function main(): Promise<void> {
  const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as Corpus;

  const dataDir = join(EVAL_ROOT, '.wctx-data');
  if (existsSync(EVAL_ROOT)) rmSync(EVAL_ROOT, { recursive: true, force: true });
  mkdirSync(EVAL_ROOT, { recursive: true });

  const context = openContext({ dataDir, create: true });
  try {
    process.stdout.write('Building evaluation corpus…\n');
    const { keyToId, distractorIds } = buildCorpus(context, corpus);

    const evidenceCount = listEvidence(context.db, { limit: 500 }).length;
    process.stdout.write(
      `  ${corpus.sessions.length} sessions · ${evidenceCount} evidence items · ` +
        `${corpus.queries.length} queries\n`,
    );

    // Conflicts: recorded, deliberately left unresolved.
    for (const [a, b] of corpus.conflicts) {
      const sourceId = keyToId.get(a);
      const targetId = keyToId.get(b);
      if (sourceId !== undefined && targetId !== undefined) {
        relateEvidence(context.db, sourceId, targetId, 'contradicts');
      }
    }

    process.stdout.write('Applying staleness…\n');
    const freshness = applyStaleness(context, corpus, keyToId);
    process.stdout.write(
      `  ${freshness.detected}/${freshness.expected} expected-stale items detected` +
        (freshness.misclassified.length > 0
          ? `; ${freshness.misclassified.length} misclassified\n`
          : '\n'),
    );

    const results = CONFIGURATIONS.map((configuration) => {
      process.stdout.write(`Running ${configuration.label}…\n`);
      return runConfiguration(context, corpus, keyToId, distractorIds, configuration);
    });

    // ---- report ----------------------------------------------------------
    const cpu = cpus()[0]?.model ?? 'unknown CPU';
    const environment = {
      platform: `${platform()} ${release()}`,
      cpu,
      cores: cpus().length,
      memoryGB: round(totalmem() / 1024 ** 3, 1),
      node: process.version,
      dbSizeKB: round(
        (context.db
          .prepare<[], { size: number }>(
            `SELECT page_count * page_size AS size FROM pragma_page_count(), pragma_page_size()`,
          )
          .get()?.size ?? 0) / 1024,
      ),
    };

    process.stdout.write('\n');
    process.stdout.write(
      `${'configuration'.padEnd(38)} top-1  top-5   MRR   repo  noise  median ms  chars\n`,
    );
    process.stdout.write(`${'-'.repeat(38)} -----  -----  -----  -----  -----  ---------  -----\n`);
    for (const result of results) {
      process.stdout.write(
        `${result.label.padEnd(38)} ` +
          `${result.top1.toFixed(2).padStart(5)}  ` +
          `${result.top5.toFixed(2).padStart(5)}  ` +
          `${result.mrr.toFixed(2).padStart(5)}  ` +
          `${result.repositoryAttribution.toFixed(2).padStart(5)}  ` +
          `${result.distractorsPerQuery.toFixed(2).padStart(5)}  ` +
          `${result.medianLatencyMs.toFixed(2).padStart(9)}  ` +
          `${String(result.medianResponseChars).padStart(5)}\n`,
      );
    }

    const full = results.find((result) => result.id === 'full');
    const misses = full?.outcomes.filter((outcome) => !outcome.top5) ?? [];
    if (misses.length > 0) {
      process.stdout.write('\nQueries the shipped configuration misses entirely:\n');
      for (const miss of misses) {
        process.stdout.write(
          `  - "${miss.query}" (from ${miss.from}, expected ${miss.expected.join(', ')})\n`,
        );
      }
    }
    if (freshness.misclassified.length > 0) {
      process.stdout.write('\nFreshness misclassifications:\n');
      for (const entry of freshness.misclassified) process.stdout.write(`  - ${entry}\n`);
    }

    const payload = {
      generatedAt: new Date().toISOString(),
      environment,
      corpus: {
        repositories: 3,
        sessions: corpus.sessions.length,
        evidenceItems: evidenceCount,
        queries: corpus.queries.length,
        staleTargets: corpus.staleTargets.length,
        expectedStaleItems: freshness.expected,
        conflictPairs: corpus.conflicts.length,
      },
      freshness,
      configurations: results,
    };
    writeFileSync(RESULTS_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    process.stdout.write(`\nWrote ${RESULTS_PATH}\n`);
  } finally {
    context.close();
  }
}

await main();
