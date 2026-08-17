# Progress

Continuity file. Updated at the end of every phase so a fresh agent session can continue without
reconstructing the project.

Environment: Node v24.3.0, pnpm 11.5.1, git 2.41.0, macOS (darwin 25.5.0), Xirp 0.12.1,
SQLite 3.53.4, TypeScript 7.0.2.

**Current state: the vertical slice is complete and the definition of done is met except for the
optional web UI.** 183 tests passing; `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm demo`, and
`pnpm eval` all pass — verified from a fresh `git clone` as well as in place.

The Xirp adapter has been exercised against a **real live session**, not only fixtures. That found a
payload-shape bug (see `docs/research/xirp.md` and commit `944ef6a`) that fixtures could not have
surfaced: importing a real session produced no repository, branch, or commit. Fixed and covered by
regression tests built from captured, scrubbed payloads.

---

## Phases 0–1 — Preflight and research ✅

Research docs in `docs/research/`, ADRs in `docs/decisions/`.

**Key outcome:** the Xirp adapter did not need to be a stub. Xirp publishes `$CHIRP_SQUAB_PATH` to
every session process, and that CLI exposes two read-only, versioned, harness-agnostic commands
(`--session-history` → `squab.session-history/v2`, `session-parse` → `squab.session-parsed/v1`). Xirp
does not own the transcript; the harness does. Every claim is labelled CONFIRMED / LIKELY / UNKNOWN
with the command that establishes it.

Deviation recorded: the requirementspecifies `@modelcontextprotocol/sdk`, current official docs use
`@modelcontextprotocol/server` v2. We followed the docs ([ADR 0003](docs/decisions/0003-mcp-server-package.md)).

## Phase 2 — Scaffold ✅

Strict TypeScript, Vitest, oxlint (typescript-eslint does not support TS 7), Prettier, SQLite schema
with three FTS5 indexes, transactional migration runner, error taxonomy with stable exit codes,
stderr-only logger, `wctx init`, `wctx doctor`.

## Phase 3 — Catalog ✅

Workspaces, repositories (deduplicated on realpath), many-to-many membership, directional typed
relations traversed in both directions, `CatalogProvider` seam, FTS5 query builder, CLI for all three.

## Phase 4 — Session adapters ✅

`SessionAdapter` interface; generic-JSONL, Claude Code, and Xirp adapters; deterministic extraction;
cross-repository attribution with repository-relative paths; transcript copy plus redacted copy;
duplicate detection; `wctx sessions discover/import/list/show/delete`.

Xirp adapter verified live: it discovered this build's own session with the correct cwd and message
count.

## Phase 5 — Evidence and search ✅

Evidence table for all seven kinds; extractor providers (deterministic, fixture, manual, documented
LLM placeholder); FTS5 candidates plus explainable ranking; scope as a filter; agent-facing formatting
with token budgets, trust preamble, and injection neutralization; `wctx search`, `wctx evidence`,
`wctx sessions finalize`.

The requirements's critical acceptance test passes.

## Phases 6–7 — MCP server and git freshness ✅

Seven MCP tools (one write), resources plus templates, verified against a real JSON-RPC handshake via
`scripts/mcp-probe.mjs`. Freshness diffs referenced files between source commit and HEAD with
`unknown` as a first-class answer; verdicts cached.

## Phase 8 — Demo ✅

`pnpm demo`: five beats, deterministic, offline, no credentials. Three synthetic repositories created
outside the product repo, its own data directory.

## Phase 10 — Evaluation ✅

`pnpm eval`: 3 configurations × 15 queries over 28 evidence items in 4 repositories / 2 workspaces.
Results in `docs/evaluation-results.json`, methodology and limitations in `docs/evaluation.md`.

Honest outcome: the corpus is not hard enough to differentiate hit-rate (top-5 = 1.00 everywhere).
Topology measurably improved ordering (MRR 0.839 → 0.867), made repository attribution exact, and
eliminated unrelated-repository results (0.20 → 0.00 per query).

## Post-brief work ✅

- **`wctx capture`** — one command that imports the current session if needed and records what it
  learned, defaulting to the ambient session (`CHIRP_SESSION_ID`). The MCP `finalize_session` tool
  now resolves-or-imports too, so an agent can pass its own harness session id and never has to know
  an internal one. This closed the sharpest usability gap in the tool.
- **Renamed to `wctx`** (command, package, product) with `~/.wctx` and `WCTX_HOME`; the legacy home
  and env var are still honoured so an existing store is never orphaned.
- **Self-match prevention** in search (`excludeSessionId`), adopted after reviewing DeepSeek
  Harness's session-query subsystem.
- **Live Xirp verification**, which found and fixed the single-manifest payload bug.

## Phase 11 — Documentation ✅

README, `docs/architecture.md`, `docs/security.md`, `docs/demo.md`, `docs/evaluation.md`,
`docs/portfolio/{project-summary,resume-bullets}.md`, `docs/launch/linkedin-draft.md`, CHANGELOG,
CONTRIBUTING, LICENSE (MIT — all runtime dependencies are MIT; TypeScript is Apache-2.0 and dev-only),
KNOWN_LIMITATIONS, FINAL_REPORT.

---

## What was tested

`pnpm test` — 183 tests across 12 files. Unit tests cover path normalization, slug validation, FTS
query escaping, ranking boosts, redaction, adapter normalization, and migrations. Integration tests
run against real SQLite databases and real git repositories in temp directories, covering catalog
duplication, session import and attribution, the cross-repository acceptance test, freshness
classification, and the MCP tool surface.

Manually verified: the CLI end to end, the MCP wire protocol via `scripts/mcp-probe.mjs`, `pnpm demo`,
`pnpm eval`, the compiled `dist/` CLI, a live Xirp session import, and a full clean-clone run
(`install` → `typecheck` → `build` → `test` → `demo`).

## Important assumptions

- Xirp research covers **one version** (0.12.1) and **one harness** (`claude`). `codex` / `gemini`
  ParsedSession message shapes are unverified; the adapter pins schema strings and fails loudly.
- Xirp delegating MCP configuration to the harness is LIKELY, not CONFIRMED.
- Migration 001 was edited twice during the build (index uniqueness, per-repository commit column)
  because no database had been released. From 0.1.0 onward, add new numbered migrations instead.
- Ranking weights are hand-chosen and were *not* tuned against the evaluation.

## Current known failures

None. No skipped or flaky tests.

## What remains

**Phase 9 — web UI (optional).** The requirements lists it as the first thing to cut, and the CLI is
polished. If built: overview, workspace, repository, session, evidence, and search pages over the
existing service layer (`web/` with React + Vite), no duplicated SQL, freshness badges.

Backlog beyond the prototype, highest value first — see FINAL_REPORT.md for detail:

1. Automatic finalization via a harness `stop` hook.
2. A harder evaluation corpus with near-duplicate findings.
3. Conflict detection and supersession suggestions.
4. Xirp adapter hardening across versions and harnesses.
5. Backstage `catalog-info.yaml` import behind the existing seam.

## Exact next command

```bash
# Verify the current state from a clean checkout:
pnpm install && pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm demo

# If continuing with the optional web UI (Phase 9):
pnpm create vite web --template react-ts
```
