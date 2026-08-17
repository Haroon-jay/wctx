# Workspace Evidence — project summary

## Problem

A coding-agent session is scoped to a repository, because that is where files are edited. The system
under investigation is not. So a session in a UI repository works out that the real cause is in an
SDK — and a fresh session opened in that SDK a week later starts from zero. The knowledge existed,
was written down in a transcript, and is unreachable.

The workaround people actually use is pasting the old conversation into the new session. That does not
scale, it carries no provenance, and it silently ages: pasted context asserts things about code that
may have changed since.

## Why existing tools were insufficient for this experiment

Ten comparable projects were surveyed before writing code
([`docs/research/competitive-landscape.md`](../research/competitive-landscape.md)). Several are
excellent and two are close neighbours:

- **context-router** already does multi-repo workspaces with observations and ADRs. Its unit of memory
  is an observation written at commit or edit time, and its cross-repo edges are inferred from imports
  and contracts.
- **anchor** already does confidence, freshness, and cross-repo impact — derived from merged GitHub
  PR history.
- **agentmemory** already does automatic session capture across agents, with 12 hooks, 54 MCP tools,
  embeddings, and session replay.

What none of them centres, and what this experiment is about:

1. **The unit is a finished session, decomposed into evidence.** Not a note written mid-flow, not a
   merged PR. Most agent work never becomes a PR — the dead ends, the "it's actually the SDK's fault"
   discovery, the question nobody resolved. That is exactly the material worth keeping.
2. **Each evidence item points at the repository it is *about*, not the one the session ran in.** That
   asymmetry is the whole product, and it turns out to have real consequences (see Hardest decisions).
3. **Retrieval is explained.** A cross-repository hit is surprising, so every result carries the reason
   it was selected: "docs-ui-demo uses upload-sdk-demo (direct consumer)", "matches symbol
   uploadDocument".
4. **Historical evidence is not treated as current truth.** Every result carries a git-derived
   freshness verdict, and `unknown` is a first-class answer.

## Architecture

```text
Xirp · Claude Code · Codex · generic JSONL
        ↓  session adapters          ← only code that knows a vendor format
   NormalizedSession
        ↓  deterministic extraction (files, commands, errors — no LLM)
   structured evidence (findings, decisions, questions, constraints)
        ↓
   workspace catalog · SQLite + FTS5 + git
        ↓
   CLI · MCP · web UI                ← one service layer, no duplicated logic
```

Full reasoning: [`docs/architecture.md`](../architecture.md).

- **TypeScript**, strict, on Node 22+. No ORM: FTS5 virtual tables, `bm25()`, and ranking expressions
  need raw SQL anyway.
- **SQLite + FTS5** as the only index. No embeddings, deliberately
  ([ADR 0002](../decisions/0002-fts-before-embeddings.md)).
- **Four runtime dependencies**: `@modelcontextprotocol/server`, `better-sqlite3`, `commander`, `zod`.
- **159 tests**, integration ones running against real SQLite databases and real git repositories in
  temp directories.

## Hardest implementation decisions

### 1. Which commit does a cross-repository finding belong to?

The bug that taught me the answer: evidence about `upload-sdk` inherited the session's start commit from
`docs-ui`, where that SHA does not exist. Every cross-repository freshness check returned
`unknown` — the exact case the product exists to serve, silently broken.

The fix was a schema change: `session_repositories` records **each linked repository's own HEAD** at
import time, and evidence resolves its source commit for the repository it is about. Provenance is
per-repository or it is meaningless.

### 2. Ranking that can explain itself

Additive boosts over normalized bm25, with two rules that took a while to get right:

- The topology terms (`same_repository`, `direct_relation`, `indirect_relation`, `same_workspace`) are
  **mutually exclusive**, most-specific-first. Stacking them triple-counts one fact.
- **Scope is a filter, not a score.** Evidence from a repository with no relation and no shared
  workspace is excluded outright. The evaluation showed why: without it, plain FTS5 returned evidence
  from an unrelated product in 3 of 15 queries.

Every weight lives in one config object so the evaluation can vary them, and every applied boost emits
a human-readable reason. The reasons are not decoration — they are what makes a surprising result
trustworthy.

### 3. Refusing to guess

Several places could produce a plausible answer cheaply and chose not to:

- **Freshness** returns `unknown` for a pruned commit, a missing repository, or no file references,
  rather than defaulting to `current`.
- **Workspace inference** stops and lists the options when a repository belongs to several.
- **No heuristic finding extraction.** A regex for "I found that" would generate confident nonsense,
  which is precisely what the trust model exists to prevent. Findings come from the agent, a fixture,
  or (unimplemented, documented) an LLM.
- **The Xirp adapter pins its schema versions** and raises `AdapterSchemaMismatch` on an unknown one.

### 4. Making an unglamorous layer load-bearing

FTS5 `MATCH` is a query language, not a string. `upload-sdk-demo` alone fails with
`no such column: demo`. And under OR semantics, the stopwords in "quantum tunnelling in the build
pipeline" matched *every* stored document, after which normalized relevance dressed the least-bad one
up as a confident top hit. A ~120-line query builder — tokenize, quote, drop stopwords, join
explicitly — fixed both a crash class and a silent quality failure.

### 5. Researching the integration instead of assuming it

The requirements permitted a stubbed Xirp adapter. Ninety minutes of read-only investigation found that Xirp
publishes `$CHIRP_SQUAB_PATH` to every session process, and that the CLI there exposes two versioned,
explicitly harness-agnostic commands. It also established that **Xirp does not own the transcript** —
the harness does — so the adapter delegates to the Claude Code adapter for the file while keeping
Xirp's own session id, which survives harness moves. Every claim in
[`docs/research/xirp.md`](../research/xirp.md) is labelled CONFIRMED, LIKELY, or UNKNOWN with the
command that establishes it.

## Tradeoffs

| Chose | Over | Because |
|---|---|---|
| FTS5 only | Embeddings / hybrid | Queries are identifiers and error strings; embeddings add a model dependency and a potential egress path. Revisit on measured failure. |
| Declared relations | Inferred from imports/lockfiles | Inference is a code-analysis project in itself, and others do it well. Declared edges are exact and enough to prove the retrieval idea. |
| Post-session import | In-session `save_memory` calls | Agents demonstrably skip mandatory saves under load; other projects report the same. Import and audit the transcript instead. |
| 7 MCP tools | A broad surface | Every tool result costs context. A small, ordered surface is a feature. |
| Copy transcripts in | Reference them in place | Claude Code deletes its own after 30 days; provenance pointing at a deleted file is not provenance. |
| Git diff freshness | Semantic verification | Answerable and honest. Semantic checking needs an LLM and would still be a guess. |

## Evaluation

`pnpm eval`, 15 queries over 28 evidence items in 4 repositories across 2 workspaces:

| Configuration | top-1 | top-5 | MRR | repo attribution | unrelated results/query | median latency |
|---|---|---|---|---|---|---|
| plain FTS5 | 0.73 | 1.00 | 0.839 | 0.93 | 0.20 | 1.86 ms |
| + workspace | 0.73 | 1.00 | 0.836 | 0.93 | 0.00 | 1.71 ms |
| shipped | 0.73 | 1.00 | 0.867 | 1.00 | 0.00 | 1.62 ms |

Freshness: 8/8 expected-stale items detected, 0 misclassified.

The honest read: **this corpus is not hard enough to differentiate hit-rate** — FTS5 alone finds the
right item. What topology measurably bought was ordering precision, exact repository attribution, and
zero context pollution from an unrelated product. Reporting that, rather than the flattering version,
is the point of [`docs/evaluation.md`](../evaluation.md).

## What I would build next

1. **Automatic finalization** via a harness `stop` hook. The single biggest gap: evidence exists only
   when someone remembers to record it. The hook path is confirmed to exist; installing one mutates
   harness configuration, which is why it stayed out of the prototype.
2. **A harder evaluation corpus** — many near-duplicate findings across more repositories — to test
   whether topology helps *find* rather than only *order*. Right now I can't claim it does.
3. **Conflict detection.** The schema supports `contradicts` and `superseded`; nothing populates them
   automatically. Two sessions disagreeing about the same file is a detectable and high-value signal.
4. **Relation inference as a suggestion.** Read lockfiles and imports, propose edges, let the human
   confirm. Keeps declared edges exact while removing the setup cost.
5. **Local embeddings, but only after (2).** The evaluation should decide this, not intuition.
