import type { Database } from 'better-sqlite3';
import { nowIso } from '../shared/time.js';
import { MIGRATIONS, type Migration } from './migrations/index.js';

const MIGRATIONS_TABLE = /* sql */ `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`;

export function schemaVersion(db: Database): number {
  const row = db
    .prepare<[], { version: number | null }>(
      `SELECT MAX(version) AS version FROM schema_migrations`,
    )
    .get();
  return row?.version ?? 0;
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .prepare<[string], { name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name = ?`,
    )
    .get(name);
  return row !== undefined;
}

/**
 * Applies pending migrations in order, each inside its own transaction so a failure leaves the
 * database at the last good version rather than half-migrated. Returns the applied migrations.
 */
export function runMigrations(db: Database): Migration[] {
  db.exec(MIGRATIONS_TABLE);
  const current = tableExists(db, 'schema_migrations') ? schemaVersion(db) : 0;
  const pending = MIGRATIONS.filter((m) => m.version > current).toSorted(
    (a, b) => a.version - b.version,
  );

  for (const migration of pending) {
    db.transaction(() => {
      db.exec(migration.sql);
      db.prepare(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`).run(
        migration.version,
        migration.name,
        nowIso(),
      );
    })();
  }

  return pending;
}
