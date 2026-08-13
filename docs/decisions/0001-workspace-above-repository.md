# 0001 — The workspace is the context boundary, the repository is the edit boundary

Date: 2026-08-13
Status: accepted

## Context

A coding-agent session is scoped to a repository because that is where files are edited. But the
system under investigation spans several repositories, so a session in one repository routinely
discovers facts about another. Today that knowledge dies with the session.

Existing memory tools mostly scope memory to "a project" (one directory) or to a global pool. The
first cannot represent cross-repository facts; the second loses the topology that makes a fact
relevant.

## Decision

Introduce a **workspace** as a first-class entity above repositories, with:

- many-to-many membership (a repository may belong to several workspaces, e.g. a shared library);
- directional, typed relations between repositories (`uses`, `depends_on`, `calls`, `imports`,
  `consumes_api`, `provides_api`, `shares_schema_with`, `related`);
- retrieval that uses workspace membership and relation edges as **ranking signals**, not as hard
  filters.

Repository stays the edit boundary; we never widen the agent's write scope.

## Consequences

- Ranking must explain itself. "Same workspace" and "source repository is a direct consumer" are
  returned as reasons, because a cross-repository result is surprising unless justified.
- Relation traversal is direction-aware but not direction-restricted: if `docs-ui` uses
  `upload-sdk`, a session in `upload-sdk` still wants `docs-ui`'s findings. The inverse edge is what
  makes the primary use case work; the reason string records which direction matched.
- The catalog needs its own commands and tests (duplicate-path prevention, path normalisation,
  slug validation) before any session work is useful.
- A `CatalogProvider` interface keeps the door open to sourcing the catalog from Backstage later
  without touching retrieval.

## Alternatives rejected

- **Directory-scoped memory only.** Cannot express the primary use case.
- **One global memory pool.** Retrieval loses the signal that makes a cross-repo hit trustworthy.
- **Monorepo assumption.** Multi-repo products are exactly the case that hurts.
- **Inferring relations from code (imports, lockfiles, OpenAPI).** Attractive and already done well
  by others; it is a code-analysis project in its own right. Declared relations are cheap, exact,
  and enough to prove the retrieval idea. Inference is a documented follow-up.
