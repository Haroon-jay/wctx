# Contributing

## Setup

```bash
pnpm install
pnpm demo      # confirms the whole loop works before you change anything
```

Requires Node 22+, pnpm, and git. `better-sqlite3` ships prebuilt binaries; if your platform needs a
source build, `pnpm rebuild better-sqlite3` will do it.

## Checks

Everything must pass before a commit:

```bash
pnpm typecheck   # tsc --noEmit, strict
pnpm lint        # oxlint
pnpm test        # vitest
pnpm build       # tsc to dist/
pnpm demo        # must work with no credentials
```

`pnpm eval` regenerates `docs/evaluation-results.json`. Re-run it if you touch ranking, and update
the numbers quoted in `docs/evaluation.md` — never edit those numbers by hand.

## Where things go

| Change | Location | Notes |
|---|---|---|
| Support a new agent's transcripts | `src/importers/<agent>.ts` | Implement `SessionAdapter`, return a `NormalizedSession`, register in `registry.ts`. Adapters must never write to a table. |
| Schema change | `src/db/migrations/` | Add a new numbered migration; never edit a released one. |
| New retrieval signal | `src/retrieval/ranking.ts` + `src/config/index.ts` | Add the weight to the config object. Every signal must emit a human-readable reason. |
| New MCP tool | `src/mcp/tools.ts` | Add to `TOOLS`. Keep the surface small: seven tools is a feature. |
| New CLI command | `src/cli/commands/` | Support `--json`, and send diagnostics to stderr. |

## Conventions that are load-bearing

These are not style preferences; breaking them causes real bugs, and each has a test.

1. **Never write to stdout outside the output helpers.** `wctx mcp` speaks MCP over stdout and
   `--json` must stay parseable. The logger writes to stderr and cannot be configured otherwise.
2. **Never pass user text to FTS5 `MATCH`.** Use `toMatchQuery()`. A bare hyphenated token is FTS5
   syntax and errors with `no such column: …`.
3. **Provenance is per repository.** Evidence about repository B must carry B's commit, not the
   commit of whichever repository the session ran in.
4. **Canonicalize paths before comparing them.** `canonicalizePath()` resolves symlinks and handles
   paths that no longer exist.
5. **Validate through the shared Zod schemas.** The CLI, the MCP write tool, and the fixture
   extractor all use the same ones, so validation cannot drift between them.
6. **Treat transcript text as untrusted.** Anything session-derived that reaches a model goes through
   `sanitizeUntrusted()` and carries the trust preamble.
7. **`unknown` is a valid answer.** Freshness, workspace inference, and repository attribution all
   report uncertainty rather than guessing. A confident wrong answer is the failure mode this project
   exists to prevent.

## Tests

- `tests/unit/` — pure logic: query building, ranking, redaction, normalization, migrations.
- `tests/integration/` — real SQLite and real git repositories in temp directories. Use
  `buildDemoWorkspace()` from `tests/helpers/workspace.ts` so every test exercises the same topology
  the demo and evaluation use.

Write the failing test first when fixing a bug. Several of the sharper bugs in this codebase — the
wrong-repository provenance, the stopword false positives, the duplicated activity events — were
found by a test written before the fix, and the commit messages say so.

If a test's premise turns out to be wrong, fix the test and say so explicitly. Do not adjust the
product to satisfy an assertion that was describing the wrong behaviour.

## Commits

One real milestone per commit, passing `pnpm typecheck` and `pnpm test`. Explain *why*, and mention
bugs the work uncovered. No backdating, no empty commits, no splitting finished work into fake
history.

## Privacy

Never commit a transcript, a database, or anything derived from a real session. `.gitignore` covers
the data directory, but the responsibility is yours. Demo and test fixtures must be synthetic; if you
need a hostile example, invent one (see `tests/fixtures/session-hostile.jsonl`).
