import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations, schemaVersion } from '../../src/db/migrate.js';
import { LATEST_VERSION, MIGRATIONS } from '../../src/db/migrations/index.js';

describe('migrations', () => {
  it('applies every migration to an empty database', () => {
    const db = new Database(':memory:');
    const applied = runMigrations(db);
    expect(applied).toHaveLength(MIGRATIONS.length);
    expect(schemaVersion(db)).toBe(LATEST_VERSION);
    db.close();
  });

  it('is idempotent', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    expect(runMigrations(db)).toHaveLength(0);
    expect(schemaVersion(db)).toBe(LATEST_VERSION);
    db.close();
  });

  it('creates the expected tables and FTS indexes', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const names = db
      .prepare<[], { name: string }>(`SELECT name FROM sqlite_master WHERE type IN ('table')`)
      .all()
      .map((row) => row.name);

    for (const table of [
      'workspaces',
      'repositories',
      'workspace_repositories',
      'repository_relations',
      'sessions',
      'session_repositories',
      'session_events',
      'evidence_items',
      'file_references',
      'evidence_relations',
      'freshness_checks',
      'evidence_fts',
      'sessions_fts',
      'catalog_fts',
    ]) {
      expect(names, `missing table ${table}`).toContain(table);
    }
    db.close();
  });

  it('enforces the CHECK constraints that protect data quality', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.pragma('foreign_keys = ON');

    const insertWorkspace = db.prepare(
      `INSERT INTO workspaces (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
    );
    insertWorkspace.run('ws_1', 'demo', 'Demo', 'now', 'now');

    // A repository type outside the enum is rejected.
    expect(() =>
      db
        .prepare(
          `INSERT INTO repositories (id, slug, name, canonical_path, repository_type, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('repo_1', 'a', 'A', '/tmp/a', 'banana', 'now', 'now'),
    ).toThrow();

    // Self-relations are rejected.
    db.prepare(
      `INSERT INTO repositories (id, slug, name, canonical_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('repo_1', 'a', 'A', '/tmp/a', 'now', 'now');
    expect(() =>
      db
        .prepare(
          `INSERT INTO repository_relations (id, source_repository_id, target_repository_id, type, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run('rel_1', 'repo_1', 'repo_1', 'uses', 'now'),
    ).toThrow();

    // Confidence outside [0, 1] is rejected.
    db.prepare(
      `INSERT INTO sessions (id, source, title, status, created_at) VALUES (?, ?, ?, ?, ?)`,
    ).run('ses_1', 'manual', 'S', 'imported', 'now');
    expect(() =>
      db
        .prepare(
          `INSERT INTO evidence_items (id, session_id, kind, title, body, confidence, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('ev_1', 'ses_1', 'finding', 'T', 'B', 1.5, 'now', 'now'),
    ).toThrow();

    db.close();
  });

  it('allows a repository to belong to several workspaces', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.pragma('foreign_keys = ON');
    db.prepare(
      `INSERT INTO repositories (id, slug, name, canonical_path, created_at, updated_at)
       VALUES ('repo_1','shared','Shared','/tmp/shared','now','now')`,
    ).run();
    for (const slug of ['alpha', 'beta']) {
      db.prepare(
        `INSERT INTO workspaces (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, 'now', 'now')`,
      ).run(`ws_${slug}`, slug, slug);
      db.prepare(
        `INSERT INTO workspace_repositories (workspace_id, repository_id, created_at)
         VALUES (?, 'repo_1', 'now')`,
      ).run(`ws_${slug}`);
    }
    const row = db
      .prepare<[], { n: number }>(
        `SELECT COUNT(*) AS n FROM workspace_repositories WHERE repository_id = 'repo_1'`,
      )
      .get();
    expect(row?.n).toBe(2);
    db.close();
  });

  it('rejects duplicate canonical paths', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const insert = db.prepare(
      `INSERT INTO repositories (id, slug, name, canonical_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'now', 'now')`,
    );
    insert.run('repo_1', 'a', 'A', '/tmp/same');
    expect(() => insert.run('repo_2', 'b', 'B', '/tmp/same')).toThrow(/UNIQUE/);
    db.close();
  });
});
