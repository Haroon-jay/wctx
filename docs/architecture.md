# Architecture

## The shape of the problem

A coding-agent session is scoped to a repository, because that is where files are edited. The system
under investigation is not. So a session in one repository routinely learns something about another,
and today that knowledge dies when the session ends.

```text
Repository boundary          Workspace boundary
what can this agent edit?    what related evidence can it retrieve?
```

Workspace Evidence keeps the first and adds the second. It never widens an agent's write scope.

## Data flow

```text
                    Session sources
     ┌───────────┬───────────────┬──────────────┐
     │           │               │              │
   Xirp     Claude Code       Codex      Generic JSONL
     │           │               │              │
     └───────────┴───────┬───────┴──────────────┘
                         │
                 Session adapters            src/importers/
                         │                   (the only code that knows a vendor format)
                         ▼
                 NormalizedSession           src/sessions/schema.ts
                         │
          ┌──────────────┴───────────────┐
          ▼                              ▼
   Raw transcript copy          Deterministic extraction    src/sessions/normalize.ts
   (+ redacted copy)            files, tools, commands,
   ~/.workspace-evidence/       errors, timestamps
                                         │
                                         ▼
                              Structured evidence          src/evidence/
                    findings · decisions · changes · questions
                    constraints · file and symbol references
                                         │
                                         ▼
                              Workspace catalog             src/catalog/
                    workspaces · repositories · directional relations
                                         │
                              SQLite + FTS5 + git           src/db/ src/git/
                                         │
                  ┌──────────────────────┼──────────────────────┐
                  ▼                      ▼                      ▼
                 CLI                    MCP                  Web UI
              src/cli/               src/mcp/                 web/
                                         │
                              Claude Code · Codex · Xirp
```

Every surface reads the same service layer. There is no separate UI backend and no duplicated SQL —
the web UI calls the same functions the CLI does, and the MCP tool layer is a thin adapter over them.

## Layers, and why each boundary exists

### `src/importers/` — adapters

The only place that knows about a vendor transcript format. Each adapter implements
`availability() / discover() / load() / canHandle()` and returns a `NormalizedSession`; none of them
may touch a database table. That boundary is what makes supporting a new agent a ~150-line file
rather than a cross-cutting change.

The fallback chain is ordered most-specific-first, so `--adapter` is rarely needed:

```text
xirp (bare UUIDs) → claude-code (paths in its own store) → generic-jsonl (any .jsonl/.json)
```

The Xirp adapter shells out read-only to the CLI Xirp publishes as `$CHIRP_SQUAB_PATH`, pins the
`squab.session-history/v2` and `squab.session-parsed/v1` schemas, and fails loudly on an unknown
version rather than guessing. Because Xirp orchestrates a harness rather than owning the transcript,
it delegates to the Claude Code adapter for the underlying file while keeping Xirp's own session id —
that id survives harness moves and forks, the harness id does not. See
[`research/xirp.md`](research/xirp.md).

### `src/sessions/` — normalization and storage

Two kinds of extraction, deliberately separated:

- **Deterministic** (always correct, no model): files read and written, commands run, searches,
  errors, timestamps, branch, commits. Derived by inspection of tool calls.
- **Structured** (requires judgement): findings, decisions, unresolved questions. These come from the
  agent via `finalize_session`, from a fixture, or from an optional LLM. The core product works with
  none of them available — a session still contributes provenance and activity.

There is deliberately no heuristic that infers findings from transcript prose. A regex looking for
"I found that" would produce confident nonsense, which is precisely what the trust model exists to
prevent.

Storage does the cross-repository attribution that the whole product depends on: the session's
primary repository comes from its `cwd`, but every event path is mapped back to whichever registered
repository contains it and linked with a role (`primary`, `modified`, `referenced`). Paths are stored
repository-relative so they survive a checkout moving and so they match what `git diff` speaks.

### `src/catalog/` — the workspace model

Borrowed from Backstage's Component/System split: repository ≈ Component, workspace ≈ System. See
[`research/portal-backstage.md`](research/portal-backstage.md).

Relations are directional and typed, and traversal follows them in **both** directions. If
`docs-ui` uses `upload-sdk`, a session in `upload-sdk` still wants what `docs-ui` learned — that inverse
hop is the primary use case. The matched direction is recorded so a result can say "a direct
consumer" rather than a vague "related".

A `CatalogProvider` interface exists with a `LocalCatalogProvider` implementation and a documented
`BackstageCatalogProvider` placeholder, so a team whose catalog already lives elsewhere could source
it without touching retrieval.

### `src/evidence/` — evidence and trust

One table for all evidence kinds, with file/symbol references, evidence-to-evidence relations, and a
status lifecycle (`active`, `stale`, `disputed`, `superseded`).

Two decisions worth calling out:

- **Evidence points at the repository it is *about*.** Usually not the repository the session ran in.
  Its source commit is resolved *for that repository* — the commit that repository was at when the
  session ran — because inheriting the session's own commit would attach a SHA that does not exist in
  the target repository's history, and every cross-repository freshness check would return `unknown`.
- **Confidence is optional.** A missing value is honest; a default of 1.0 would assert certainty the
  source never claimed.

`freshness.ts` answers one narrow, answerable question: have the referenced files changed between the
source commit and HEAD? It returns `current`, `possibly_stale`, `stale`, or `unknown`, and `unknown`
is a first-class answer — no source commit, a pruned commit, a missing repository, or no file
references all report it rather than guessing.

### `src/retrieval/` — search and ranking

Two stages:

1. **Candidates** — SQLite FTS5 over evidence titles, bodies, file paths, symbols, and catalog
   context, with per-column bm25 weights (title 8, symbols 6, paths 4, body 3, context 1) and 6×
   over-fetch, because structural signals routinely promote a result the text score would bury.
2. **Ranking** — additive boosts over normalized text relevance, every weight in one configuration
   object, and every contribution paired with a human-readable reason.

```text
score = fts_relevance
      + (same_repository | direct_relation | indirect_relation | same_workspace)   ← mutually exclusive
      + file_overlap + symbol_overlap
      + freshness + confidence + recency_decay + kind
```

The topology terms are mutually exclusive, most-specific-first, so one fact is not counted three
times. Scope is a *filter*, not a score: evidence from a repository with no relation and no shared
workspace is excluded, which is what keeps an unrelated project out of an agent's context window.

`query.ts` is load-bearing and unglamorous: user text is never passed to `MATCH`. Every token is
extracted, quoted, and joined explicitly, and stopwords are dropped — otherwise "quantum tunnelling
in the build pipeline" matches every document in the corpus on "in" and "the" and the least-bad of
them is presented as a confident hit.

### `src/mcp/` — the agent interface

Seven tools, ordered for progressive disclosure:

```text
workspace_overview     orient (called once, ~1,800 token budget)
search_session_evidence find (5 results, ~300 tokens each)
get_evidence           read one thing fully
get_session_evidence   go deeper (transcript only on explicit opt-in)
get_related_repositories  understand the topology
verify_finding_freshness  check before acting
finalize_session       the single write tool
```

Tools are plain data — name, Zod schema, handler over a `Context` — so they are unit-testable with no
transport and no client. `server.ts` maps them onto the SDK and owns nothing else.

## Storage

```text
~/.workspace-evidence/          # or $WORKSPACE_EVIDENCE_HOME, or --data-dir
├── workspace-evidence.db       # SQLite: catalog, sessions, evidence, FTS5 indexes
├── transcripts/                # raw imported transcripts
├── redacted/                   # redacted copies — the only ones ever served
├── imports/
├── logs/
└── config.json                 # ranking weights, retrieval limits, redaction patterns
```

Transcripts are copied in at import time rather than referenced in place: Claude Code deletes its own
transcripts after `cleanupPeriodDays` (30 by default), and provenance that points at a deleted file is
not provenance.

## Design constraints held throughout

| Constraint | Consequence |
|---|---|
| Local-first, no account | No auth layer; the process boundary is the security boundary |
| No mandatory embeddings | FTS5 plus structural signals; revisit only on measured failure ([0002](decisions/0002-fts-before-embeddings.md)) |
| No ORM | FTS5 virtual tables, `bm25()`, and ranking expressions need raw SQL anyway |
| stdout is the MCP protocol | The logger is physically incapable of writing to stdout |
| Transcripts are untrusted | Evidence is labelled as historical, instruction-like lines are neutralised |
| Adapters never write tables | A new agent format stays a single file |
| Every weight in one object | The evaluation can vary them; no magic numbers in ranking code |
