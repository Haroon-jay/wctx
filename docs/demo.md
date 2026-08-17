# Demo and setup

## The 60-second version

```bash
pnpm install
pnpm demo
```

No API key, no network, no account. The demo creates three synthetic git repositories under
`/tmp/wctx-demo`, uses its own data directory, and never touches
`~/.wctx`. Re-running it reproduces the same state exactly.

What it shows, in five beats:

1. **A product spanning three repositories** — `docs-ui-demo` *uses* `upload-sdk-demo` *calls*
   `storage-api-demo`, registered as one workspace.
2. **A finished session in `docs-ui-demo`** — it investigated a document upload failure, discovered
   the cause is in the SDK, and recorded two findings, a decision, and an open question before ending.
3. **A fresh session in `upload-sdk-demo` asks a plain question** — "Has the upload session expiration
   issue already been investigated?" — and gets the earlier session's evidence back, each result
   carrying its source session, repository, commit, files, and *why it was selected*.
4. **The same answer through MCP**, which is how an agent actually receives it.
5. **Someone edits the SDK** — and the freshness check flips the finding from `current` to `stale`,
   so the agent is told to re-read the code instead of trusting the finding.

## Trying it by hand

```bash
export WCTX_HOME=/tmp/wctx-demo/.wctx-data

pnpm dev workspace show docs-platform
pnpm dev repo show upload-sdk-demo
pnpm dev sessions list
pnpm dev sessions show <session-id> --events
pnpm dev search "uploadDocument retry" --repo upload-sdk-demo --explain
pnpm dev evidence show <evidence-id>
pnpm dev evidence verify <evidence-id>
pnpm dev mcp-info
```

`--explain` prints the per-signal score components, which is the quickest way to see how the ranking
actually decided.

## Real installation

```bash
pnpm install
pnpm build
npm link            # optional: puts `wctx` on your PATH

wctx init
wctx doctor
```

`wctx doctor` checks the database, migrations, directory permissions, git, and each session adapter,
and prints MCP configuration hints. Every check that can fail explains how to fix it.

### Registering your own workspace

```bash
wctx workspace create my-platform --description "What this system is"

wctx repo add ~/code/web-app   --workspace my-platform --type frontend
wctx repo add ~/code/js-sdk    --workspace my-platform --type sdk
wctx repo add ~/code/api       --workspace my-platform --type service

wctx relation add web-app js-sdk --type uses --evidence "imports @acme/sdk"
wctx relation add js-sdk  api    --type calls --evidence "POST /v1/upload"
```

Relations are declared, not inferred. Nothing reads your imports or lockfiles, so an undeclared
relation is invisible to ranking — two or three edges per repository is usually enough.

### Importing sessions

```bash
wctx sessions discover                    # what is available, read-only
wctx sessions discover --cwd ~/code/api   # scoped to one repository
wctx sessions import <reference>           # a transcript path or an Xirp session id
wctx sessions import ./session.jsonl --repo api --workspace my-platform
```

The adapter is auto-detected: a bare UUID goes to Xirp, a path inside `~/.claude/projects` to the
Claude Code adapter, any other `.jsonl`/`.json` to the generic importer. Force one with `--adapter`.

An imported session immediately contributes provenance and deterministic activity. To add findings:

```bash
# From an agent, over MCP — the normal path:
#   finalize_session({ sessionId, summary, findings: [...], decisions: [...] })

# Or by hand:
wctx sessions finalize <session-id> \
  --summary "Traced the upload failure into the SDK" \
  --finding "SDK does not retry expired sessions :: uploadDocument returns the 419 as terminal" \
  --repo js-sdk \
  --file "src/upload/upload.ts#uploadDocument"

# Or from a JSON file:
wctx sessions finalize <session-id> --fixture ./evidence.json
```

## MCP setup

### Claude Code

```bash
claude mcp add wctx -- wctx mcp
```

### Codex and other MCP clients

```json
{
  "mcpServers": {
    "wctx": {
      "command": "wctx",
      "args": ["mcp"]
    }
  }
}
```

Add `"env": { "WCTX_HOME": "/path/to/data" }` to point at a non-default data directory.

### Xirp

Xirp delegates MCP configuration to the harness it launches (`claude`, `codex`, `gemini`), so
configure it for that agent using one of the snippets above. Nothing Xirp-specific is required.
See [`research/xirp.md`](research/xirp.md) §9 for the evidence behind that, including what remains
unverified.

### Inspecting the server

```bash
npx @modelcontextprotocol/inspector wctx mcp   # interactive
node scripts/mcp-probe.mjs                     # scripted handshake, prints every response
```

## How an agent should use it

The server ships instructions telling the agent to:

1. call `workspace_overview` with `currentPath` at the start of a session in an unfamiliar
   repository;
2. call `search_session_evidence` before investigating anything that might already have been
   investigated;
3. read a promising result with `get_evidence`, then `verify_finding_freshness` before acting;
4. call `finalize_session` at the end of substantive work, attaching the repository each finding is
   *about* and the files and symbols it concerns.

`wctx instructions --write` installs that guidance into your project's `CLAUDE.md` / `AGENTS.md`,
which is what makes steps 2 and 4 habitual rather than remembered. It writes between markers, so
re-running after an upgrade updates the block in place instead of appending a second copy.

## Recording a demo

For a 30–60 second capture:

1. Show `wctx sessions show <session-a>` — a finished investigation with its findings. *(0–10s)*
2. `cd` into the other repository. Show that it is a different, fresh session. *(10–15s)*
3. Ask the agent: "Has the upload session expiration issue already been investigated?" *(15–25s)*
4. Show the MCP call and the returned evidence — source session, repository, commit. *(25–40s)*
5. Show the freshness verdict after the file has changed. *(40–55s)*

The value must be visible before the 20-second mark, which means starting from the retrieval, not
from the setup. `pnpm demo` prints exactly this sequence if you need a script to follow.
