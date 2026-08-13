# Research: competitive landscape

Research date: 2026-08-13. Repository metadata (stars, license, last push) read from the GitHub
API on that date; capability claims are taken from each project's own README. Nothing below
asserts that a project *cannot* do something — only what its public documentation emphasises.

| Project | Lang | License | Stars | Last push |
|---|---|---|---|---|
| [rohitg00/agentmemory](https://github.com/rohitg00/agentmemory) | TypeScript | Apache-2.0 | 26,961 | 2026-08-10 |
| [DeusData/codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) | C | MIT | 38,815 | 2026-08-13 |
| [Gentleman-Programming/engram](https://github.com/Gentleman-Programming/engram) | Go | MIT | 5,991 | 2026-07-30 |
| [campfirein/byterover-cli](https://github.com/campfirein/byterover-cli) | TypeScript | custom | 4,938 | 2026-06-25 |
| [basicmachines-co/basic-memory](https://github.com/basicmachines-co/basic-memory) | Python | AGPL-3.0 | 3,652 | 2026-08-13 |
| [Dicklesworthstone/cass_memory_system](https://github.com/Dicklesworthstone/cass_memory_system) | TypeScript | custom | 412 | 2026-08-12 |
| [pouyahasanamreji/continuum](https://github.com/pouyahasanamreji/continuum) | TypeScript | none stated | 107 | 2026-05-14 |
| [mohankrishnaalavala/context-router](https://github.com/mohankrishnaalavala/context-router) | Python | custom | 11 | 2026-06-12 |
| [pratik7368patil/anchor](https://github.com/pratik7368patil/anchor) | TypeScript | MIT | 1 | 2026-07-02 |
| [JosiahMcj/Rewind](https://github.com/JosiahMcj/Rewind) | Python | MIT | 0 | 2026-07-18 |

No source code was copied from any of these projects.

---

## The three closest projects

### context-router — the nearest neighbour

Its README leads with "multi-repo workspaces" and a `workspace.yaml`, persistent
**observations** + **decisions** (ADRs with a supersession lifecycle), FTS, freshness, and
auto-capture hooks (git `post-commit` → observation per commit; Claude Code `PostToolUse` →
save on Edit/Write). `workspace detect-links` infers cross-repo edges from Python imports and
OpenAPI/protobuf/GraphQL contracts, and `workspace pack` returns a unified ranked pack.

- **Memory boundary:** workspace of N repos, treated as one searchable graph.
- **Capture:** commit hooks and tool-use hooks — memory accretes *while* you work.
- **Overlap with us:** highest of any project. Workspace-above-repo, observations/decisions,
  FTS-first, freshness.
- **Where we differ:** its unit of memory is an observation written at commit/edit time. Ours is
  a *completed session*, imported after the fact and decomposed into evidence items that each
  carry the session, commit, files, and symbols they came from. Cross-repo edges there are
  inferred from code/contracts; ours are declared catalog relations that feed ranking and produce
  human-readable reasons.

### anchor — the nearest neighbour on trust

Anchor indexes GitHub PR history, code, tests, regressions, and cross-repo impact, and returns
"PR citations, confidence, freshness, strict-mode filtering, relevant tests, regression memory,
and cross-repo impact". `strict: true` + `minConfidence` will return "No reliable historical
evidence found" rather than weak matches — an admirable posture we copy in spirit.

- **Memory boundary:** repo memory + org memory over an allowlist of GitHub repositories.
- **Capture:** merged PR history and current code, refreshed daily.
- **Where we differ:** PRs record what was *merged*. Most agent work never becomes a PR — the
  dead ends, the "it's actually the SDK's fault" discovery, the question nobody resolved. We
  index the investigation, not the merge, and we need no GitHub auth.

### agentmemory — the nearest neighbour on session capture

12 lifecycle hooks, 54 MCP tools, embeddings + hybrid retrieval, structured observations,
session replay with a scrubbing timeline, and `import-jsonl` for existing Claude Code
transcripts. Its README also documents a real trap we inherit: Claude Code's
`cleanupPeriodDays` (default 30) deletes JSONL transcripts, so import-only capture silently
loses old history.

- **Memory boundary:** global memory server shared across agents (`localhost:3111`).
- **Where we differ:** breadth vs. shape. 54 tools and a global memory pool optimise for "the
  agent remembers everything". We expose 7 tools over one question — *what did a prior session in
  a related repository learn about this?* — and we treat the workspace topology as the routing
  key.

## The rest, briefly

- **codebase-memory-mcp** — code intelligence: 158 languages into a persistent knowledge graph,
  sub-ms queries. Structure of code as it exists now; no session history. Complementary, not
  competing.
- **engram** — agent-agnostic Go binary, SQLite + FTS5, MCP + HTTP + CLI + TUI. Strong
  single-project local memory; its README does not emphasise multi-repository topology or
  transcript-derived provenance.
- **basic-memory** — markdown-file knowledge base (Obsidian-compatible) built from conversations.
  Human-editable notes as the substrate; not session/Git provenance.
- **byterover-cli** — a curated, shareable context tree with team sharing. Curation-first.
- **cass_memory_system** — procedural memory ("how to do things here") distilled across agents,
  embeddings-heavy.
- **continuum** — shared vector memory plus an agent registry for multi-agent orchestration;
  orchestration is explicitly out of our scope.
- **Rewind** — nightly "dreaming" daemon that consolidates finished Claude Code transcripts into
  durable facts, with review-gated updates and pre-registered evaluation bars. Closest in
  *philosophy* (post-session processing beats in-session discipline) and single-agent /
  single-store in scope.

## What we reused as an idea

1. **Post-session processing over agent discipline** (Rewind, agentmemory): agents skip
   `save_memory` calls under load. Import and audit the transcript instead. The requirements says the
   same in §17.3.
2. **Supersession as a lifecycle, not a delete** (context-router): evidence gets
   `active | stale | disputed | superseded` rather than being removed.
3. **Fail closed on weak evidence** (anchor): returning nothing beats returning a confident stale
   claim. Our freshness status is part of every result, and low-confidence stale evidence ranks
   below fresh evidence.
4. **Transcript retention is a real hazard** (agentmemory): we copy the raw transcript into our
   own data directory at import time so a harness cleanup does not erase provenance.

## What we deliberately do not duplicate

Embeddings and vector stores (FTS5 until an evaluation shows it failing), a code knowledge graph,
a global always-on memory daemon, session replay UI, agent orchestration, team/cloud sync, and a
large MCP tool surface.

## Positioning sentence

> Existing tools remember *what you told them* or *what your code looks like*. Workspace Evidence
> remembers *what a finished session in a related repository figured out* — with the session,
> commit, files, and symbols attached, and a staleness check on top.
