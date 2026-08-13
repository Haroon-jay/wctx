# Decisions

Running log of decisions that shaped the implementation. Substantial ones get their own record in
`docs/decisions/`.

| # | Decision | Rationale | Record |
|---|---|---|---|
| 1 | Workspace is a first-class entity above repositories; relations are directional and typed | The primary use case (a session in repo A learning about repo B) cannot be expressed by directory-scoped memory, and a global pool loses the topology that makes a hit trustworthy | [0001](docs/decisions/0001-workspace-above-repository.md) |
| 2 | SQLite FTS5 only; no embeddings | Queries are identifier- and error-string-shaped, which FTS5 handles well; embeddings would add a model dependency and a potential egress path. Revisit only on measured failures | [0002](docs/decisions/0002-fts-before-embeddings.md) |
| 3 | MCP dependency is `@modelcontextprotocol/server` v2, not `@modelcontextprotocol/sdk` | Current official MCP TypeScript docs use it; the requirements own rule is to prefer current MCP docs | [0003](docs/decisions/0003-mcp-server-package.md) |
| 4 | The Xirp adapter is a real adapter, not a stub | Research found documented, versioned, read-only export commands (`squab --session-history`, `squab session-parse`). The requirements's stub fallback is unnecessary | [research](docs/research/xirp.md) |
| 5 | Never read Xirp's PGlite database directly | It is held open by a live `postmaster`, is an internal schema, and the CLI already exposes everything needed. Reading it would be fragile and would risk mutating Xirp state | [research](docs/research/xirp.md) |
| 6 | Working notes are not committed to this repository | They are scratch planning material with no value to a reader of the code, and keeping them out avoids publishing anything that was never meant to be public. They stay on disk, gitignored | — |
| 7 | Raw transcripts are copied into our own data directory at import time | Claude Code deletes transcripts older than `cleanupPeriodDays` (default 30). Provenance that points at a deleted file is not provenance | [landscape](docs/research/competitive-landscape.md) |
| 8 | No ORM; hand-written SQL and a small migration runner | FTS5 virtual tables, ranking expressions, and the `bm25()` call need raw SQL anyway; an ORM would sit in the way at prototype scale | — |
| 9 | Relation traversal is direction-aware but not direction-restricted for retrieval | If `docs-ui` uses `upload-sdk`, a session in `upload-sdk` still wants `docs-ui`'s findings — the inverse edge is the primary use case. The matched direction is reported in the ranking reason | [0001](docs/decisions/0001-workspace-above-repository.md) |
