# Progress

Continuity file. Updated at the end of every phase so a fresh agent session can continue
without reconstructing the project. Newest phase last.

Environment recorded at start: Node v24.3.0, pnpm 11.5.1, git 2.41.0, macOS (darwin 25.5.0),
Xirp 0.12.1.

---

## Phase 0 + 1 — Preflight and research (complete)

### What was completed

- Inspected the target directory. It contained only the requirements and an empty git repository
  (`master`, zero commits). Nothing was overwritten.
- Created `PROGRESS.md`, `DECISIONS.md`, `KNOWN_LIMITATIONS.md`, `.gitignore`, `README.md`.
- Researched Xirp session access **read-only** and found a documented export path (see below).
- Researched the current MCP TypeScript server API, Backstage/Portal catalog modelling, and ten
  comparable open-source projects.
- Wrote `docs/research/{xirp,mcp,portal-backstage,competitive-landscape}.md` and
  `docs/decisions/000{1,2,3}-*.md`.

### What was tested

Nothing executable exists yet. Research claims were verified by running the commands recorded in
`docs/research/xirp.md` ("Reproducing this research") and by reading each competitor's own README
plus GitHub API metadata.

### Key research outcome

The Xirp adapter does **not** have to be a stub. Xirp publishes `CHIRP_SQUAB_PATH` to every
session process, and that CLI offers two read-only, versioned, harness-agnostic commands:

```bash
node "$CHIRP_SQUAB_PATH" --session-history          # squab.session-history/v2
node "$CHIRP_SQUAB_PATH" session-parse <id>         # squab.session-parsed/v1
```

`--session-history` gives `sessionId`, `currentAgent`, `currentPath` (the underlying harness
transcript), and `cwd` (repository attribution). `session-parse` gives normalized messages with
role, timestamp, a `message` / `tool_use` type discriminator, and the original harness record under
`raw`. Xirp itself does not own the transcript; the harness does.

### Important assumptions

- Only Xirp 0.12.1 with the `claude` harness was observed. `codex` / `gemini` ParsedSession message
  shapes are unverified, so the adapter validates the schema envelope and fails loudly on mismatch.
- MCP configuration appears to be delegated by Xirp to the underlying harness (LIKELY, not
  CONFIRMED) — so documenting standard Claude Code / Codex MCP config is the plan.
- The requirements deviates from current MCP docs on the package name; we follow the docs
  (`@modelcontextprotocol/server` v2). Recorded in `docs/decisions/0003-mcp-server-package.md`.

### Current known failures

None.

### What remains

Phases 2–11 (scaffold → catalog → sessions → evidence/search → MCP → git freshness → demo → web
UI → evaluation → docs).

### Exact next command

```bash
# Phase 2: project scaffold
pnpm init && pnpm add -D typescript tsx vitest @types/node
```
