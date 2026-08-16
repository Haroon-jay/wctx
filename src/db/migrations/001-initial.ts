/**
 * Initial schema.
 *
 * Notes on choices that are not obvious:
 * - Timestamps are ISO-8601 UTC text. SQLite has no date type, and text sorts correctly.
 * - `repositories.canonical_path` is a resolved realpath and is UNIQUE: registering the same
 *   repository twice through different symlinks is the most likely way to corrupt attribution.
 * - FTS5 tables are content-ful copies maintained explicitly by the repository layer rather than
 *   by triggers. Two of the indexed columns (`paths`, `symbols`) are aggregates over
 *   `file_references`, so a per-row trigger cannot keep them correct anyway.
 * - `unicode61` + `porter` tokenizing, with `-` and `_` treated as token characters so
 *   `uploadDocument`, `upload_session_image`, and `session-expired` behave sensibly.
 */
export const MIGRATION_001 = {
  version: 1,
  name: 'initial',
  sql: /* sql */ `
--------------------------------------------------------------------------------
-- Catalog
--------------------------------------------------------------------------------

CREATE TABLE workspaces (
  id          TEXT PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  description TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE repositories (
  id              TEXT PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  canonical_path  TEXT NOT NULL UNIQUE,
  git_remote      TEXT,
  default_branch  TEXT,
  repository_type TEXT NOT NULL DEFAULT 'other'
                  CHECK (repository_type IN
                    ('frontend','sdk','service','library','wasm','other')),
  description     TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE workspace_repositories (
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id)   ON DELETE CASCADE,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  role          TEXT,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (workspace_id, repository_id)
);

CREATE INDEX idx_workspace_repositories_repo ON workspace_repositories(repository_id);

CREATE TABLE repository_relations (
  id                   TEXT PRIMARY KEY,
  source_repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  target_repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  type                 TEXT NOT NULL CHECK (type IN
                         ('uses','depends_on','calls','imports','consumes_api',
                          'provides_api','shares_schema_with','related')),
  evidence             TEXT,
  created_at           TEXT NOT NULL,
  UNIQUE (source_repository_id, target_repository_id, type),
  CHECK (source_repository_id <> target_repository_id)
);

CREATE INDEX idx_relations_source ON repository_relations(source_repository_id);
CREATE INDEX idx_relations_target ON repository_relations(target_repository_id);

--------------------------------------------------------------------------------
-- Sessions
--------------------------------------------------------------------------------

CREATE TABLE sessions (
  id                    TEXT PRIMARY KEY,
  external_id           TEXT,
  source                TEXT NOT NULL CHECK (source IN
                          ('xirp','claude-code','codex','generic-jsonl','manual')),
  title                 TEXT NOT NULL,
  workspace_id          TEXT REFERENCES workspaces(id)   ON DELETE SET NULL,
  primary_repository_id TEXT REFERENCES repositories(id) ON DELETE SET NULL,
  cwd                   TEXT,
  agent                 TEXT,
  model                 TEXT,
  branch                TEXT,
  start_commit          TEXT,
  end_commit            TEXT,
  started_at            TEXT,
  ended_at              TEXT,
  status                TEXT NOT NULL DEFAULT 'imported'
                        CHECK (status IN ('imported','processed','failed')),
  raw_transcript_path   TEXT,
  summary               TEXT,
  message_count         INTEGER NOT NULL DEFAULT 0,
  /** Hash of the normalized transcript; blocks re-importing the same content twice. */
  content_hash          TEXT,
  metadata_json         TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL
);

-- (source, external_id) is the natural key and duplicate imports are rejected on it in the import
-- path, but the index is deliberately NOT unique: --force exists precisely to re-import a session
-- that has since continued, and two snapshots of the same external session are legitimate.
CREATE INDEX idx_sessions_external ON sessions(source, external_id);
-- content_hash, by contrast, IS unique: two rows with byte-identical content are always a mistake.
-- --force stores NULL here, and SQLite treats NULLs as distinct.
CREATE UNIQUE INDEX idx_sessions_content_hash ON sessions(content_hash)
  WHERE content_hash IS NOT NULL;
CREATE INDEX idx_sessions_repo ON sessions(primary_repository_id);
CREATE INDEX idx_sessions_workspace ON sessions(workspace_id);

CREATE TABLE session_repositories (
  session_id    TEXT NOT NULL REFERENCES sessions(id)     ON DELETE CASCADE,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  role          TEXT NOT NULL CHECK (role IN ('primary','referenced','modified','related')),
  /**
   * HEAD of *this* repository when the session was imported.
   *
   * Per-repository on purpose. A session that ran in docs-ui and recorded a finding about uploadSdk
   * must attach uploadSdk's commit to that finding: docs-ui's SHA does not exist in uploadSdk, so
   * inheriting it would make every cross-repository freshness check return unknown.
   */
  head_commit   TEXT,
  PRIMARY KEY (session_id, repository_id, role)
);

CREATE INDEX idx_session_repositories_repo ON session_repositories(repository_id);

-- Deterministic, LLM-free extraction output: what the session actually did.
CREATE TABLE session_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq           INTEGER NOT NULL,
  type          TEXT NOT NULL CHECK (type IN
                  ('file_read','file_write','file_edit','command','search',
                   'error','decision','discovery','other')),
  occurred_at   TEXT,
  repository_id TEXT REFERENCES repositories(id) ON DELETE SET NULL,
  file_path     TEXT,
  symbol        TEXT,
  tool_name     TEXT,
  detail        TEXT,
  UNIQUE (session_id, seq)
);

CREATE INDEX idx_session_events_session ON session_events(session_id, type);
CREATE INDEX idx_session_events_path ON session_events(file_path);

--------------------------------------------------------------------------------
-- Evidence
--------------------------------------------------------------------------------

CREATE TABLE evidence_items (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id)     ON DELETE CASCADE,
  workspace_id  TEXT REFERENCES workspaces(id)            ON DELETE SET NULL,
  /** The repository the evidence is *about* — often not the session's primary repository. */
  repository_id TEXT REFERENCES repositories(id)          ON DELETE SET NULL,
  kind          TEXT NOT NULL CHECK (kind IN
                  ('finding','decision','change','unresolved_question',
                   'known_issue','architecture','constraint')),
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  confidence    REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','stale','disputed','superseded')),
  source_commit TEXT,
  extractor     TEXT,
  reviewed      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE INDEX idx_evidence_session ON evidence_items(session_id);
CREATE INDEX idx_evidence_repo ON evidence_items(repository_id, status);
CREATE INDEX idx_evidence_workspace ON evidence_items(workspace_id, status);

CREATE TABLE file_references (
  id            TEXT PRIMARY KEY,
  evidence_id   TEXT NOT NULL REFERENCES evidence_items(id) ON DELETE CASCADE,
  repository_id TEXT REFERENCES repositories(id)            ON DELETE SET NULL,
  path          TEXT NOT NULL,
  symbol        TEXT,
  line_start    INTEGER,
  line_end      INTEGER,
  relation      TEXT NOT NULL DEFAULT 'mentioned' CHECK (relation IN
                  ('read','modified','created','deleted','mentioned'))
);

CREATE INDEX idx_file_references_evidence ON file_references(evidence_id);
CREATE INDEX idx_file_references_path ON file_references(path);
CREATE INDEX idx_file_references_symbol ON file_references(symbol);

CREATE TABLE evidence_relations (
  source_evidence_id TEXT NOT NULL REFERENCES evidence_items(id) ON DELETE CASCADE,
  target_evidence_id TEXT NOT NULL REFERENCES evidence_items(id) ON DELETE CASCADE,
  type               TEXT NOT NULL CHECK (type IN
                       ('supports','contradicts','supersedes','extends','related')),
  created_at         TEXT NOT NULL,
  PRIMARY KEY (source_evidence_id, target_evidence_id, type)
);

-- Cache of the last freshness verdict. Cheap to recompute, but storing it lets
-- "workspace_overview" report a stale count without shelling out to git N times.
CREATE TABLE freshness_checks (
  evidence_id     TEXT PRIMARY KEY REFERENCES evidence_items(id) ON DELETE CASCADE,
  status          TEXT NOT NULL CHECK (status IN ('current','possibly_stale','stale','unknown')),
  checked_at      TEXT NOT NULL,
  source_commit   TEXT,
  head_commit     TEXT,
  changed_files   TEXT NOT NULL DEFAULT '[]',
  deleted_files   TEXT NOT NULL DEFAULT '[]',
  explanation     TEXT
);

--------------------------------------------------------------------------------
-- Full-text search
--------------------------------------------------------------------------------

CREATE VIRTUAL TABLE evidence_fts USING fts5(
  evidence_id UNINDEXED,
  title,
  body,
  paths,
  symbols,
  context,
  tokenize = "porter unicode61 remove_diacritics 2 tokenchars '-_'"
);

CREATE VIRTUAL TABLE sessions_fts USING fts5(
  session_id UNINDEXED,
  title,
  summary,
  tokenize = "porter unicode61 remove_diacritics 2 tokenchars '-_'"
);

CREATE VIRTUAL TABLE catalog_fts USING fts5(
  entity_kind UNINDEXED,
  entity_id UNINDEXED,
  slug,
  name,
  description,
  tokenize = "porter unicode61 remove_diacritics 2 tokenchars '-_'"
);
`,
};
