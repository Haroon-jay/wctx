# Résumé bullets

Every number below is measured by `pnpm eval` / `pnpm test` and recorded in
[`docs/evaluation-results.json`](../evaluation-results.json). Nothing is estimated. If a number
changes, regenerate it and update this file — do not round it up.

## Full set

> Built a local-first MCP server and CLI that turns completed coding-agent sessions into
> evidence-backed engineering context shared across related Git repositories, in TypeScript on
> SQLite/FTS5 with four runtime dependencies and no cloud service.

> Designed a session-adapter layer for Xirp, Claude Code, and generic JSONL transcripts, normalizing
> them into findings, decisions, unresolved questions, file and symbol references, and per-repository
> Git provenance; established the Xirp integration through read-only investigation and documented every
> claim as CONFIRMED, LIKELY, or UNKNOWN.

> Implemented relation-aware cross-repository retrieval combining SQLite FTS5 with workspace topology,
> relation direction, file and symbol overlap, evidence freshness, and confidence, where every result
> carries the human-readable reason it was selected.

> On a synthetic 15-query multi-repository evaluation, the relevant prior session appeared in the top
> five for 15 of 15 queries and ranked first for 11 of 15, with a median local retrieval latency of
> 1.6 ms; adding workspace topology to plain FTS5 improved mean reciprocal rank from 0.839 to 0.867,
> made repository attribution exact (0.93 → 1.00), and eliminated results from unrelated repositories
> (0.20 → 0.00 per query).

> Built Git-based staleness verification that diffs each finding's referenced files between its source
> commit and HEAD, detecting 8 of 8 seeded stale findings with zero misclassifications, and returning
> "unknown" rather than guessing when history has been rewritten.

## Short versions

**One line:**

> Built a local-first MCP context layer that shares evidence-backed findings from completed coding
> sessions across related Git repositories, with provenance and Git-based staleness checks.

**Two lines:**

> Built a local-first MCP server and CLI (TypeScript, SQLite/FTS5) that turns finished coding-agent
> sessions into structured engineering evidence and serves it to future sessions in related
> repositories, with per-repository Git provenance and staleness verification.
> On a 15-query synthetic evaluation: top-5 recall 15/15, top-1 11/15, 1.6 ms median retrieval,
> and zero results leaked from unrelated repositories.

## Interview talking points

Each of these is a real decision with a real consequence, not a rehearsed anecdote.

- **The bug that changed the schema.** Evidence about repository B inherited the session's commit from
  repository A, where that SHA does not exist, so every cross-repository freshness check silently
  returned `unknown` — the exact case the product exists to serve. Fixing it meant recording each
  linked repository's own HEAD at import time. Provenance is per-repository or it is meaningless.
- **Why the ranking explains itself.** A cross-repository result is surprising; without a reason the
  user cannot tell insight from noise. Every boost emits a phrase, and the phrasing depends on
  relation direction — "a direct dependency" versus "a direct consumer" are different claims.
- **A nonsense query returning confident results.** Under OR semantics, the stopwords in "quantum
  tunnelling in the build pipeline" matched every document, and normalized relevance presented the
  least-bad as a top hit. Feeding an agent irrelevant evidence is worse than returning nothing.
- **Reporting an evaluation that did not prove what I hoped.** Plain FTS5 matched the shipped
  configuration on hit-rate; the corpus was too easy. The doc says so, names the experiment that would
  settle it, and keeps the claim narrow.
- **Researching an integration instead of assuming it.** The requirements allowed a stubbed adapter; ninety
  minutes of read-only investigation found a documented, versioned export path — and established that
  the harness, not the orchestrator, owns the transcript, which changed the adapter's design.
- **Where I refused to guess.** Freshness returns `unknown` on rewritten history; workspace inference
  stops and lists options; there is no heuristic that invents findings from transcript prose.
