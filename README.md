# Workspace Evidence

Cross-repository session context for coding agents.

Your system spans multiple repos. Your agent's context should too.

```text
Session in Repo A
        ↓
discovers behavior in Repo B
        ↓
Workspace Evidence
        ↓
fresh session in Repo B retrieves it
```

## Scope

A local-first context layer that turns *completed* coding-agent sessions into structured,
evidence-backed engineering context, and serves it to future sessions over MCP. It keeps a catalog
of related repositories grouped into workspaces with directional relations between them, normalizes
sessions from Xirp, Claude Code, and generic JSONL into one shape, extracts findings, decisions,
changes, and unresolved questions with the source session, Git commit, files, and symbols attached,
and ranks retrieval using both text relevance (SQLite FTS5) and workspace topology. Every result
carries provenance and a freshness verdict, because historical evidence is a lead, not current
truth.

Everything runs on your machine. No cloud account, no embeddings, no transcript upload.

**Status:** in active development. This README is expanded at the end of the build; see
[`PROGRESS.md`](PROGRESS.md) for where the work currently stands, and
[`KNOWN_LIMITATIONS.md`](KNOWN_LIMITATIONS.md) for what it does not do.

## Documentation

- [`docs/research/xirp.md`](docs/research/xirp.md) — how Xirp session data is read (CONFIRMED / LIKELY / UNKNOWN)
- [`docs/research/mcp.md`](docs/research/mcp.md) — MCP server implementation path
- [`docs/research/portal-backstage.md`](docs/research/portal-backstage.md) — catalog modelling inspiration
- [`docs/research/competitive-landscape.md`](docs/research/competitive-landscape.md) — ten comparable projects, honestly
- [`DECISIONS.md`](DECISIONS.md) — decision log

## Non-affiliation

Workspace Evidence is an independent open-source experiment inspired by public ideas from Xirp,
Spotify Portal, Backstage, and MCP.

It is not affiliated with or endorsed by Spotify.
