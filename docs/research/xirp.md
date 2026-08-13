# Research: Xirp session access

Research date: 2026-08-13
Environment: Xirp 0.12.1 (`CHIRP_VERSION=0.12.1`, `CHIRP_BUILD_SHA=175617c`), macOS (darwin 25.5.0), edition `external`.

All inspection was **read-only**. No Xirp file was modified, and no Xirp state was mutated.
Every statement below is classified `CONFIRMED`, `LIKELY`, or `UNKNOWN`.

---

## 1. Xirp exposes a session export CLI

**Status: CONFIRMED**

Xirp ships an internal orchestrator CLI called `squab`, whose absolute path is published to
every session process through an environment variable:

```text
CHIRP_SQUAB_PATH=/Applications/Xirp.app/Contents/Resources/app.asar.unpacked/node_modules/@chirp/squab/dist/cli.js
```

`node "$CHIRP_SQUAB_PATH" --help` documents two commands relevant to this project:

```text
squab --session-history [<id>]     List sessions, or print one manifest.
squab session-parse <id> [--summary] [--since <iso>] [--limit <n>]
                                   Print the canonical ParsedSession JSON for <id>
                                   (harness-agnostic; consumed by Chirp + scripts).
```

Both emit versioned JSON on stdout. The `session-parse` help text explicitly describes the
output as canonical and harness-agnostic, i.e. it is an intended integration surface, not a
private internal dump.

Evidence: `squab --help` output, captured 2026-08-13.

## 2. Session list format

**Status: CONFIRMED**

`node "$CHIRP_SQUAB_PATH" --session-history` returns, filtered to the current working directory:

```json
{
  "schema": "squab.session-history/v2",
  "kind": "list",
  "cwd": "/Users/…/workspace-evidence",
  "count": 1,
  "manifests": [
    {
      "sessionId": "fb9fb41f-b87f-4d8b-85c6-bfa187d98a47",
      "currentAgent": "claude",
      "currentPath": "/Users/…/.claude/projects/<slug>/<uuid>.jsonl",
      "historyLength": 1,
      "createdAt": "2026-08-13T17:26:53.761Z"
    }
  ]
}
```

Implications for Workspace Evidence:

- `cwd` gives repository attribution for free.
- `currentPath` points at the **underlying agent's** transcript file.
- `historyLength` > 1 indicates a session that was moved/forked across harnesses.

## 3. Parsed session format

**Status: CONFIRMED**

`node "$CHIRP_SQUAB_PATH" session-parse <sessionId>` returns:

```json
{
  "schema": "squab.session-parsed/v1",
  "sessionId": "73de66ff-…",      // NOTE: the harness session id, not the squab id
  "agent": "claude",
  "model": "claude-opus-5",
  "nativeName": null,
  "metadataWatchPaths": [],
  "summary": null,
  "lastUserMessage": { "text": "…", "ts": "2026-08-13T17:27:18.387Z" },
  "messageCount": 24,
  "totalUsage": { "inputTokens": 10, "outputTokens": 2781, "cacheReadTokens": 212766, … },
  "latestUsage": { … },
  "contextWindowSize": null,
  "messages": []
}
```

`--summary` suppresses `messages`. Without it, `messages` contains normalized entries:

```json
{
  "id": "toolu_01…",
  "ts": "2026-08-13T17:27:22.742Z",
  "role": "assistant",
  "type": "tool_use",          // also: "message"
  "text": "Read({\"file_path\":\"…\"})",
  "raw": { … original harness record … },
  "usage": { … },              // assistant messages only
  "model": "claude-opus-5"     // assistant messages only
}
```

Confirmed facts:

- Messages carry a stable id, ISO timestamp, role, and a `type` discriminator that separates
  prose from tool calls.
- `raw` preserves the original harness record, so tool inputs (`raw.input`), tool names
  (`raw.name`), `cwd`, and `gitBranch` are recoverable per message.
- `--since <iso>` and `--limit <n>` allow incremental and bounded reads.

## 4. Transcript ownership

**Status: CONFIRMED**

Xirp does **not** own the transcript. It orchestrates a harness (`claude`, `codex`, `gemini`)
and the harness owns its native session store. For the `claude` harness the store is
`~/.claude/projects/<path-slug>/<sessionId>.jsonl`.

Xirp's own database is PGlite (Postgres) at
`$CHIRP_HOME/db` (`CHIRP_DB_BACKEND=pglite`), held open by a live `postmaster`. It stores
Xirp-level project/session records, not the authoritative transcript.

Consequence: reading the Xirp DB directly is both fragile and unnecessary. The
`squab session-parse` CLI is the correct read path, and `currentPath` is the fallback.

## 5. Stable identifiers

**Status: CONFIRMED, with one caveat**

Two distinct ids exist and must not be conflated:

| Id | Source | Notes |
|---|---|---|
| Xirp/squab session id | `CHIRP_SESSION_ID`, `--session-history[].sessionId` | Stable per Xirp session; survives harness moves |
| Harness session id | `session-parse[].sessionId`, transcript filename | Changes when the session forks or moves harness |

Caveat (**LIKELY**): `session-parse <squabId>` returns the *current* harness session id in the
`sessionId` field. For a session that has been moved or forked, the harness id therefore
identifies only the latest leg. Workspace Evidence stores the squab id as `externalId` and the
harness id as adapter metadata.

## 6. Repository / working directory attribution

**Status: CONFIRMED**

Three independent sources agree:

- `--session-history[].cwd` (and the `--orchestrator-list --cwd` filter).
- Each Claude transcript record carries `cwd` and `gitBranch`.
- The live process environment exposes `CHIRP_PROJECT_ID` and `CHIRP_SESSION_ID`.

This is enough to attribute a session to a registered repository without guessing.

## 7. Tool calls and file operations are stored

**Status: CONFIRMED**

`session-parse` emits `type: "tool_use"` messages whose `raw.name` and `raw.input` give the
tool name and arguments (e.g. `Read` with `file_path`). Claude's own JSONL additionally stores
`toolUseResult` on the paired `user` record and `file-history-snapshot` records. Deterministic
extraction of *files read*, *files written*, *commands run*, and *searches performed* is
therefore possible without an LLM.

## 8. Session completion event

**Status: LIKELY**

Xirp installs harness lifecycle hooks rather than emitting its own completion event:

```text
squab hook-capabilities claude
{ "schema": "squab.hook-capabilities/v1", "agent": "claude", "lastUpdated": "2026-04-29",
  "supports": { "notification": true, "preToolUse": true, "postToolUse": true,
                "stop": true, "sessionStart": true, "permissionRequest": true,
                "statusLine": true } }
```

`squab hook-script <agent> <event> --daemon-url <url>` emits an installable hook script that
POSTs a `squab.hook/v1` envelope. So a `stop`-event hook is the natural automatic-finalization
trigger. Classified LIKELY because Workspace Evidence has not installed or exercised such a
hook — doing so would mutate Xirp/harness settings files, which this research explicitly avoided.
`$CHIRP_HOME/hook-scripts/` and `hook-auth.token` exist, confirming Xirp already uses this path.

## 9. MCP configuration ownership

**Status: LIKELY (delegated to the harness)**

`squab settings <agent>` is documented as listing "the adapter's user-editable config /
instructions files". No `squab mcp-*` command exists in `--help`, and `$CHIRP_HOME/settings.json`
contains only per-harness launch defaults (`dangerously_skip_permissions`, `approval_policy`,
`sandbox_mode`, …) with no MCP section. The conclusion is that Xirp delegates MCP server
configuration to the underlying agent, so documenting standard Claude Code / Codex MCP
configuration is sufficient for Xirp users.

**UNKNOWN**: whether the Xirp GUI has a separate MCP management surface that writes elsewhere.

## 10. Everything useful is readable without mutating Xirp

**Status: CONFIRMED**

`--session-history`, `session-parse`, `--available-harnesses`, `hook-capabilities`, and
`--orchestrator-list` are all read-only reporting commands. Combined with read-only access to
the harness transcript at `currentPath`, they cover every field Workspace Evidence needs.

---

## Consequences for the implementation

1. The `XirpAdapter` is **not** a stub. It shells out to `node "$CHIRP_SQUAB_PATH"` (or a
   `--squab-path` override), validates the `squab.session-history/v2` and
   `squab.session-parsed/v1` envelopes with Zod, and refuses to proceed on a schema mismatch
   rather than guessing.
2. Schema strings are pinned and checked. A future `squab.session-parsed/v2` produces a clear
   "unsupported schema" error, not silent corruption.
3. The Claude Code adapter remains independently useful: it reads
   `~/.claude/projects/**/*.jsonl` directly and works when Xirp is not installed.
4. Automatic finalization on session end is left as a documented, opt-in follow-up because
   installing a hook mutates harness configuration.

## Open questions

| Question | Status |
|---|---|
| Does a publicly documented Xirp integration API exist beyond `squab`? | UNKNOWN — nothing found in app resources or environment |
| Is `squab.session-parsed/v1` stable across Xirp releases? | UNKNOWN — only 0.12.1 observed |
| Does the Xirp GUI expose MCP configuration? | UNKNOWN |
| Are `codex` / `gemini` ParsedSession messages shaped identically? | UNKNOWN — only the `claude` harness was installed |

## Reproducing this research

```bash
SQ="$CHIRP_SQUAB_PATH"                       # set inside any Xirp session
node "$SQ" --help
node "$SQ" --session-history
node "$SQ" session-parse "$CHIRP_SESSION_ID" --summary
node "$SQ" --available-harnesses
node "$SQ" hook-capabilities claude
```

`wctx doctor` performs an equivalent probe and reports Xirp adapter status.
