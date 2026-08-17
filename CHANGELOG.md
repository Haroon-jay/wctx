# Changelog

## 0.1.0 — 2026-08-17

First working prototype. The vertical slice is complete: a completed coding session in one repository
becomes structured, sourced evidence, and a fresh session in a related repository retrieves and
verifies it through MCP.

### Catalog

- Workspaces above repositories, with many-to-many membership.
- Repositories registered by git root and deduplicated on realpath, so the same checkout cannot
  register twice through a symlink or a subdirectory.
- Directional typed relations (`uses`, `depends_on`, `calls`, `imports`, `consumes_api`,
  `provides_api`, `shares_schema_with`, `related`), traversed in both directions for retrieval with
  depth and direction recorded.
- `CatalogProvider` seam with a local implementation and a documented Backstage placeholder.

### Sessions

- `SessionAdapter` interface with three implementations: generic JSONL, Claude Code (reads
  `~/.claude/projects` directly), and Xirp (read-only via the CLI at `$CHIRP_SQUAB_PATH`, with pinned
  schema versions).
- Deterministic, LLM-free extraction of files read and written, commands, searches, errors,
  timestamps, branch, and commits.
- Cross-repository attribution: every event path is mapped back to a registered repository and linked
  with a role, so a session that ran in one repository is findable from another it touched.
- Transcripts copied into the local data directory with a redacted copy alongside; only the redacted
  copy is ever served.
- Duplicate imports rejected by content hash and external id, with `--force` to override.

### Evidence and retrieval

- One evidence table for findings, decisions, changes, unresolved questions, known issues,
  architecture notes, and constraints, with file and symbol references, evidence relations, and a
  status lifecycle.
- Evidence points at the repository it is *about*, with its source commit resolved for that
  repository.
- SQLite FTS5 candidate generation with per-column bm25 weights, plus additive ranking over workspace
  topology, relation distance and direction, file and symbol overlap, freshness, confidence, recency
  decay, and kind — every weight in one config object, every contribution paired with a
  human-readable reason.
- Scope is a filter, not a score: evidence from unrelated repositories is excluded rather than ranked
  low.

### MCP

- Seven tools ordered for progressive disclosure, one of which writes.
- Resources at `wctx://workspace|repository|session|evidence/<id>`, plus templates.
- Enforced token budgets; raw transcripts require explicit opt-in.
- Tool failures return error results rather than protocol errors.

### Git provenance and freshness

- Source commit, branch, and per-repository HEAD captured at import.
- `verify_finding_freshness` diffs referenced files between the source commit and HEAD, returning
  `current`, `possibly_stale`, `stale`, or `unknown`, with `unknown` as a first-class answer.
- Verdicts cached so a workspace can report a stale count without a git call per item.

### Security

- Local-first with no network calls in the codebase; dependency list is four packages.
- Best-effort secret redaction across ten pattern families, documented as best-effort.
- Prompt-injection mitigation: trust preamble, structured evidence preferred over raw conversation,
  and neutralization of instruction-like lines.
- Independent deletion of transcripts and evidence.

### Tooling

- CLI: `init`, `doctor`, `workspace`, `repo`, `relation`, `sessions`, `evidence`, `search`, `mcp`,
  `mcp-info`; `--json` everywhere, diagnostics on stderr.
- `pnpm demo` — deterministic five-beat walkthrough, no credentials.
- `pnpm eval` — three ranking configurations over a synthetic 15-query corpus.
- 159 tests (unit and integration against real SQLite and real git repositories).

### Post-brief additions

- `wctx capture`: one command that imports the current session if needed and records what it learned,
  defaulting to the ambient session. The MCP `finalize_session` tool resolves-or-imports the same way,
  so an agent passes its own session id and never learns an internal one.
- Renamed to `wctx` (command, package, product), with `~/.wctx` and `WCTX_HOME`. The pre-rename
  directory, environment variable, and database filename are all still resolved, so an existing store
  is never orphaned.
- `search_session_evidence` accepts `excludeSessionId`, so evidence an agent recorded in its own
  session is not returned back to it as if it were prior work.

### Notable bugs found and fixed during the build

Each was found by a test or by using the tool, and each is described in the commit that fixed it.

- Evidence about repository B inherited the session's commit from repository A, where that SHA does
  not exist — so every cross-repository freshness check returned `unknown`.
- Stopwords under OR semantics made every document a candidate, so a nonsense query returned
  confident results.
- `withContext` closed the database in a synchronous `finally` while an async command body was still
  suspended.
- Tool results were counted as separate activity events, doubling every file read and command.
- `canonicalizePath` skipped realpath for paths that do not exist, so a deleted file never matched its
  stored path.
- A `UNIQUE` index on `(source, external_id)` made `--force` structurally impossible.
- The Claude Code `--cwd` filter compared a lossy directory slug against a real path and excluded the
  sessions it should have matched.
- An explicitly configured Xirp CLI path silently fell back to the environment.
- `slugify` kept the combining marks that NFKD separates out.
- The Xirp adapter handled only one of two `--session-history` payload shapes; the other passed
  validation while yielding nothing, so importing a **real** session produced no repository, branch,
  or commit. Found only by testing against a live session rather than fixtures.
- The rename's own compatibility shim was destroyed by the rename: a bulk find-and-replace collapsed
  `['WCTX_HOME', 'WORKSPACE_EVIDENCE_HOME']` to `['WCTX_HOME', 'WCTX_HOME']`, silently deleting the
  legacy environment-variable fallback. The database filename fallback was missing entirely, so an
  existing store reported "database missing" while full of data. Both now covered by tests.
