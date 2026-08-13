import { accessSync, constants, existsSync } from 'node:fs';
import { isInitialized, loadConfig, paths } from '../../config/index.js';
import { openContext } from '../../db/connection.js';
import { schemaVersion } from '../../db/migrate.js';
import { LATEST_VERSION } from '../../db/migrations/index.js';
import { gitVersion, isGitAvailable } from '../../git/repository.js';
import { describeAdapters } from '../../importers/registry.js';
import { dim, heading, printJson, println, STATUS_MARK, bold, cyan } from '../output.js';
import type { GlobalOptions } from '../context.js';

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
}

export interface DoctorCounts {
  workspaces: number;
  repositories: number;
  relations: number;
  sessions: number;
  evidence: number;
}

export interface DoctorReport {
  healthy: boolean;
  checks: Check[];
  counts?: DoctorCounts;
}

function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function runDoctor(global: GlobalOptions): DoctorReport {
  const p = paths(global.dataDir);
  const checks: Check[] = [];
  let counts: DoctorCounts | undefined;

  // --- data directory -------------------------------------------------------
  if (!existsSync(p.home)) {
    checks.push({
      name: 'data directory',
      status: 'fail',
      detail: `missing: ${p.home}`,
      hint: 'Run `wctx init`.',
    });
  } else if (!writable(p.home)) {
    checks.push({ name: 'data directory', status: 'fail', detail: `not writable: ${p.home}` });
  } else {
    checks.push({ name: 'data directory', status: 'ok', detail: p.home });
  }

  for (const [label, dir] of [
    ['transcripts', p.transcripts],
    ['imports', p.imports],
    ['redacted', p.redacted],
    ['logs', p.logs],
  ] as const) {
    if (!existsSync(dir)) {
      checks.push({
        name: `${label} directory`,
        status: 'warn',
        detail: 'missing',
        hint: 'Run `wctx init` to recreate it.',
      });
    } else if (!writable(dir)) {
      checks.push({ name: `${label} directory`, status: 'fail', detail: `not writable: ${dir}` });
    } else {
      checks.push({ name: `${label} directory`, status: 'ok', detail: dir });
    }
  }

  // --- config ---------------------------------------------------------------
  try {
    const config = loadConfig(p);
    checks.push({
      name: 'config',
      status: existsSync(p.configFile) ? 'ok' : 'warn',
      detail: existsSync(p.configFile)
        ? `${p.configFile} (telemetry: ${config.telemetry ? 'on' : 'off'})`
        : 'using built-in defaults (no config.json yet)',
    });
  } catch (error) {
    checks.push({
      name: 'config',
      status: 'fail',
      detail: error instanceof Error ? error.message : String(error),
      hint: 'Delete config.json and re-run `wctx init`.',
    });
  }

  // --- database -------------------------------------------------------------
  if (!isInitialized(p)) {
    checks.push({
      name: 'database',
      status: 'fail',
      detail: `missing: ${p.db}`,
      hint: 'Run `wctx init`.',
    });
  } else {
    try {
      const context = openContext({ dataDir: global.dataDir });
      try {
        const version = schemaVersion(context.db);
        checks.push({
          name: 'database',
          status: version === LATEST_VERSION ? 'ok' : 'warn',
          detail: `${p.db} (schema ${version}/${LATEST_VERSION})`,
          ...(version === LATEST_VERSION ? {} : { hint: 'Run `wctx init` to migrate.' }),
        });

        const integrity = context.db.pragma('integrity_check', { simple: true });
        checks.push({
          name: 'integrity',
          status: integrity === 'ok' ? 'ok' : 'fail',
          detail: String(integrity),
        });

        counts = {
          workspaces: count(context.db, 'workspaces'),
          repositories: count(context.db, 'repositories'),
          relations: count(context.db, 'repository_relations'),
          sessions: count(context.db, 'sessions'),
          evidence: count(context.db, 'evidence_items'),
        };
        checks.push({
          name: 'catalog',
          status: counts.repositories > 0 ? 'ok' : 'warn',
          detail:
            `${counts.workspaces} workspace(s), ${counts.repositories} repo(s), ` +
            `${counts.relations} relation(s), ${counts.sessions} session(s), ` +
            `${counts.evidence} evidence item(s)`,
          ...(counts.repositories > 0
            ? {}
            : { hint: 'Register a repository: `wctx repo add . --workspace <slug>`' }),
        });
      } finally {
        context.close();
      }
    } catch (error) {
      checks.push({
        name: 'database',
        status: 'fail',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // --- git ------------------------------------------------------------------
  checks.push(
    isGitAvailable()
      ? { name: 'git', status: 'ok', detail: gitVersion() ?? 'available' }
      : {
          name: 'git',
          status: 'fail',
          detail: 'not found on PATH',
          hint: 'Provenance and freshness checks require git.',
        },
  );

  // --- session adapters -----------------------------------------------------
  // An unavailable adapter is a warning, never a failure: the generic JSONL importer always works,
  // so a missing Xirp or Claude Code install does not make the installation unhealthy.
  let config;
  try {
    config = loadConfig(p);
  } catch {
    config = undefined;
  }
  for (const adapter of describeAdapters(config)) {
    checks.push({
      name: `adapter: ${adapter.id}`,
      status: adapter.available ? 'ok' : 'warn',
      detail:
        adapter.version === undefined ? adapter.detail : `${adapter.detail} (${adapter.version})`,
      ...(adapter.hint === undefined ? {} : { hint: adapter.hint }),
    });
  }

  const healthy = checks.every((check) => check.status !== 'fail');
  return counts === undefined ? { healthy, checks } : { healthy, checks, counts };
}

function count(db: import('better-sqlite3').Database, table: string): number {
  const row = db.prepare<[], { n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get();
  return row?.n ?? 0;
}

export function printDoctor(report: DoctorReport, options: { json: boolean }): void {
  if (options.json) {
    printJson(report);
    return;
  }
  heading('wctx doctor');
  const width = report.checks.reduce((max, check) => Math.max(max, check.name.length), 0);
  for (const check of report.checks) {
    println(`  ${STATUS_MARK[check.status]()}  ${check.name.padEnd(width)}  ${check.detail}`);
    if (check.hint !== undefined) println(`        ${dim(`↳ ${check.hint}`)}`);
  }
  println();
  println(bold('MCP setup'));
  println(`  Claude Code:  ${cyan('claude mcp add workspace-evidence -- wctx mcp')}`);
  println(`  Codex / other clients: see ${cyan('docs/demo.md')} for a config snippet.`);
  println();
  println(
    report.healthy
      ? '  All required checks passed.'
      : '  Some checks failed. Fix the items marked fail above.',
  );
}
