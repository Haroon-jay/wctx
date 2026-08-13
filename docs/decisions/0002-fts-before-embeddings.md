# 0002 — SQLite FTS5 before embeddings

Date: 2026-08-13
Status: accepted

## Context

Retrieval quality is the product. The obvious reach is for embeddings and a vector index, and
several comparable projects (agentmemory, continuum, cass_memory_system) are embedding-heavy.

Our queries are, however, unusually keyword-friendly. The things a developer asks about are
identifiers and error strings: `uploadDocument`, `session expired`, `retry`. Those are exactly
the tokens FTS5 is good at, and they are the tokens that also appear in file paths and symbol
names — which we index as separate, boostable fields.

Embeddings would also add a model dependency (download or API key), turning a zero-dependency
local tool into one with a setup step and, in the API case, an egress path for transcript-derived
text.

## Decision

Ship SQLite FTS5 as the only text index. Layer a transparent, configurable scoring model on top:

```text
score = fts_relevance
      + same_repository_boost
      + same_workspace_boost
      + direct_relation_boost
      + file_overlap_boost
      + symbol_overlap_boost
      + freshness_boost
      + confidence_boost
      + recency_boost
```

All weights live in one configuration object so the evaluation can vary them, and every applied
boost emits a human-readable reason.

Add vector search only when the evaluation shows concrete retrieval failures that FTS5 cannot
handle.

## Consequences

- Query text must be escaped/sanitised before reaching FTS5 (user text contains `"`, `*`, `-`,
  `:`, `(`, `)`, and bare `AND`/`OR`/`NEAR`, all of which are FTS5 syntax). This needs its own
  unit tests, including the failure cases in the requirements §30.4.
- Pure synonym queries ("document upload keeps timing out" → `uploadDocument`) are a known
  weakness. It is recorded in `KNOWN_LIMITATIONS.md` and measured, not hidden.
- Structural boosts must compensate: a query issued *from* a repository gets the workspace,
  relation, file, and symbol context for free, which is the part a pure vector search does not
  have.
- The evaluation compares three configurations (plain FTS, + workspace boost, + relation and
  file/symbol boosts) so the value of the topology signal is measured rather than asserted.
