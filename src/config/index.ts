import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { WctxError } from '../shared/errors.js';

/**
 * Ranking weights live in one object so the evaluation can vary them and so the ranking code has
 * no magic numbers. Values are additive bonuses on top of a normalized FTS relevance score in
 * [0, 1]; see src/retrieval/ranking.ts.
 */
export const RankingWeightsSchema = z.object({
  ftsRelevance: z.number().default(1),
  sameRepository: z.number().default(0.35),
  sameWorkspace: z.number().default(0.25),
  directRelation: z.number().default(0.3),
  indirectRelation: z.number().default(0.1),
  fileOverlap: z.number().default(0.3),
  symbolOverlap: z.number().default(0.35),
  freshnessCurrent: z.number().default(0.1),
  freshnessPossiblyStale: z.number().default(-0.05),
  freshnessStale: z.number().default(-0.2),
  confidence: z.number().default(0.15),
  recency: z.number().default(0.1),
  /** Half-life in days for the recency term. */
  recencyHalfLifeDays: z.number().default(45),
  /** Kind-specific nudges: a decision usually beats a passing mention. */
  kindBoost: z
    .record(z.string(), z.number())
    .default({ finding: 0.05, decision: 0.08, constraint: 0.05, unresolved_question: 0 }),
});

export type RankingWeights = z.infer<typeof RankingWeightsSchema>;

export const RedactionSchema = z.object({
  enabled: z.boolean().default(true),
  /** Extra user-supplied regexes (source strings, applied case-insensitively). */
  extraPatterns: z.array(z.string()).default([]),
});

export const RetrievalSchema = z.object({
  defaultLimit: z.number().int().min(1).max(50).default(5),
  excerptChars: z.number().int().min(80).max(2000).default(320),
  includeRelatedRepositories: z.boolean().default(true),
  /** How many relation hops still count as "related" for retrieval. */
  maxRelationDepth: z.number().int().min(1).max(4).default(2),
  /**
   * Verify freshness for this many top results during a search.
   *
   * The documented flow is search → get_evidence → verify_finding_freshness: three round-trips before
   * an agent can trust anything, and search reported `unchecked` for precisely the item it was about
   * to recommend. Verifying a handful of *already-ranked* results is bounded work, and verdicts are
   * cached, so it amortises to zero on repeat. This is not the per-candidate git call the cache exists
   * to avoid — that would run over the whole over-fetched candidate set.
   *
   * 0 disables it.
   */
  verifyTopResults: z.number().int().min(0).max(10).default(3),
});

export const XirpSchema = z.object({
  /** Absolute path to squab's cli.js. Defaults to $CHIRP_SQUAB_PATH at runtime. */
  squabPath: z.string().optional(),
});

/**
 * Nested defaults are written as thunks that parse an empty object: in Zod 4 `.default()` takes a
 * value of the *output* type, so `.default({})` on a schema whose fields all have defaults is a
 * type error.
 */
export const ConfigSchema = z.object({
  version: z.literal(1).default(1),
  /** Never flips to true in this prototype; present so its absence is explicit, not implied. */
  telemetry: z.literal(false).default(false),
  ranking: RankingWeightsSchema.default(() => RankingWeightsSchema.parse({})),
  redaction: RedactionSchema.default(() => RedactionSchema.parse({})),
  retrieval: RetrievalSchema.default(() => RetrievalSchema.parse({})),
  xirp: XirpSchema.default(() => XirpSchema.parse({})),
});

export type Config = z.infer<typeof ConfigSchema>;

export interface Paths {
  home: string;
  db: string;
  transcripts: string;
  imports: string;
  redacted: string;
  logs: string;
  configFile: string;
}

/** The pre-rename default, still honoured when a store already exists there. */
const LEGACY_HOME = '.workspace-evidence';
const DEFAULT_HOME = '.wctx';

/**
 * Resolution order: explicit `--data-dir`, then `WCTX_HOME`, then the legacy
 * `WCTX_HOME`, then `~/.wctx` — falling back to `~/.wctx` when that is
 * where the data actually lives.
 *
 * The legacy paths are honoured rather than migrated: silently moving somebody's database during a
 * rename is a worse failure than reading from where they put it.
 */
export function resolveHome(dataDir?: string): string {
  if (dataDir && dataDir.trim() !== '') return resolve(dataDir);

  // Note the second name is the pre-rename variable and must stay spelled out: a bulk find-and-replace
  // during the rename collapsed this array to ['WCTX_HOME', 'WCTX_HOME'], silently deleting the
  // legacy fallback it exists to provide. Covered by tests/unit/config.test.ts.
  for (const variable of ['WCTX_HOME', 'WORKSPACE_EVIDENCE_HOME']) {
    const fromEnv = process.env[variable];
    if (fromEnv && fromEnv.trim() !== '') return resolve(fromEnv);
  }

  const preferred = join(homedir(), DEFAULT_HOME);
  if (existsSync(preferred)) return preferred;

  const legacy = join(homedir(), LEGACY_HOME);
  return existsSync(legacy) ? legacy : preferred;
}

const LEGACY_DB = 'workspace-evidence.db';
const DEFAULT_DB = 'wctx.db';

/**
 * Resolves the database filename, preferring the current name but using the pre-rename one when
 * that is the file that actually exists.
 *
 * The directory fallback alone was not enough: renaming the *file* orphaned existing stores just as
 * effectively as renaming the folder would have, and the failure looked like "database missing" on a
 * store full of data.
 */
function resolveDbPath(home: string): string {
  const preferred = join(home, DEFAULT_DB);
  if (existsSync(preferred)) return preferred;
  const legacy = join(home, LEGACY_DB);
  return existsSync(legacy) ? legacy : preferred;
}

export function paths(dataDir?: string): Paths {
  const home = resolveHome(dataDir);
  return {
    home,
    db: resolveDbPath(home),
    transcripts: join(home, 'transcripts'),
    imports: join(home, 'imports'),
    redacted: join(home, 'redacted'),
    logs: join(home, 'logs'),
    configFile: join(home, 'config.json'),
  };
}

export function ensureDirectories(p: Paths): void {
  for (const dir of [p.home, p.transcripts, p.imports, p.redacted, p.logs]) {
    mkdirSync(dir, { recursive: true });
  }
}

export function isInitialized(p: Paths): boolean {
  return existsSync(p.db);
}

export function loadConfig(p: Paths): Config {
  if (!existsSync(p.configFile)) return ConfigSchema.parse({});
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p.configFile, 'utf8'));
  } catch (cause) {
    throw new WctxError('INVALID_INPUT', `config.json is not valid JSON: ${p.configFile}`, {
      hint: 'Fix or delete the file; `wctx init` will rewrite defaults.',
      cause,
    });
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new WctxError('INVALID_INPUT', `config.json failed validation: ${p.configFile}`, {
      hint: 'Fix or delete the file; `wctx init` will rewrite defaults.',
      details: { issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) },
    });
  }
  return parsed.data;
}

export function saveConfig(p: Paths, config: Config): void {
  ensureDirectories(p);
  writeFileSync(p.configFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

export const defaultConfig = (): Config => ConfigSchema.parse({});
