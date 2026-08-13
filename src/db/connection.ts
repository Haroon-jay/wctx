import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import {
  ensureDirectories,
  isInitialized,
  loadConfig,
  paths,
  type Config,
  type Paths,
} from '../config/index.js';
import { WctxError } from '../shared/errors.js';
import { logger } from '../shared/logger.js';
import { runMigrations, schemaVersion } from './migrate.js';
import { LATEST_VERSION } from './migrations/index.js';

export type Db = Database.Database;

export interface Context {
  db: Db;
  paths: Paths;
  config: Config;
  close(): void;
}

export interface OpenOptions {
  dataDir?: string;
  /** Create the data directory and run migrations if needed. `wctx init` and tests use this. */
  create?: boolean;
  readonly?: boolean;
}

function applyPragmas(db: Db, readonly: boolean): void {
  // WAL survives crashes better and lets the web UI read while the CLI writes.
  if (!readonly) db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
}

/** Opens the database, honoring --data-dir / WORKSPACE_EVIDENCE_HOME, and verifies the schema. */
export function openContext(options: OpenOptions = {}): Context {
  const p = paths(options.dataDir);

  if (!isInitialized(p) && !options.create) {
    throw new WctxError('NOT_INITIALIZED', `No database at ${p.db}`, {
      hint: 'Run `wctx init` first.',
    });
  }

  if (options.create) ensureDirectories(p);

  const db = new Database(p.db, { readonly: options.readonly ?? false });
  applyPragmas(db, options.readonly ?? false);

  if (options.create) {
    const applied = runMigrations(db);
    if (applied.length > 0) {
      logger.info('applied migrations', { count: applied.length, to: LATEST_VERSION });
    }
  } else {
    const version = schemaVersion(db);
    if (version < LATEST_VERSION) {
      db.close();
      throw new WctxError(
        'NOT_INITIALIZED',
        `Database schema is at version ${version}, expected ${LATEST_VERSION}`,
        { hint: 'Run `wctx init` to apply pending migrations.' },
      );
    }
  }

  const config = loadConfig(p);

  return {
    db,
    paths: p,
    config,
    close: () => {
      if (db.open) db.close();
    },
  };
}

/** True when a data directory exists but has no database yet. */
export function dataDirExists(dataDir?: string): boolean {
  return existsSync(paths(dataDir).home);
}

/** Runs `fn` inside a transaction. better-sqlite3 transactions are synchronous by design. */
export function transact<T>(db: Db, fn: () => T): T {
  return db.transaction(fn)();
}
