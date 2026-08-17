# Security and privacy

## What leaves your machine

Nothing.

There is no cloud service, no account, no telemetry, no analytics beacon, no remote embedding call,
and no transcript upload. `config.json` carries `"telemetry": false` as a literal type, not a
setting — it exists so its absence is explicit rather than implied.

The only outbound network capability in the codebase is the optional LLM extractor, which is **not
implemented**; the class exists to document what an implementation would require, including an
explicit opt-in and a warning that transcript text would leave the machine.

Verifiable claims:

- `grep -rn "fetch\|https://" src/` finds no request to any service.
- The dependency list is `@modelcontextprotocol/server`, `better-sqlite3`, `commander`, `zod`.
- `wctx doctor` reports the data directory and telemetry state.

## Where data is stored

```text
~/.workspace-evidence/          # override with $WORKSPACE_EVIDENCE_HOME or --data-dir
├── workspace-evidence.db       # catalog, sessions, evidence, search indexes
├── transcripts/                # raw imported transcripts
├── redacted/                   # redacted copies
└── config.json
```

File permissions are the operating system's defaults for your home directory. This is a single-user
local tool: there is no multi-tenancy and no per-record access control, and a workspace is not a
security boundary.

Nothing in this directory is ever committed. `.gitignore` covers `*.db`, `transcripts/`, `redacted/`,
`imports/`, and `logs/`.

## Transcript sensitivity

Before a raw transcript is copied into local storage, the CLI prints:

```text
Coding-agent transcripts may contain source code, file paths, credentials,
personal data, tool output, and confidential information.
```

Skip it with `--yes`, or avoid storage entirely with `--no-transcript` — the session's structured
evidence and deterministic activity are still imported, only the conversation is not kept.

Transcripts are copied rather than referenced because Claude Code deletes its own after
`cleanupPeriodDays` (30 by default). That is a durability decision with a privacy cost, and it is why
the redaction and deletion paths below exist.

## Secret redaction

Every stored transcript gets a redacted copy, and **only the redacted copy is ever served** — by the
`get_session_evidence` tool, by the CLI, and by the web UI. The raw copy stays on disk unmodified so
that provenance is not silently altered.

Pattern families covered (`src/security/redaction.ts`):

| Family | Examples |
|---|---|
| Private keys | `-----BEGIN … PRIVATE KEY-----` blocks |
| JWTs | `eyJ…` three-segment tokens |
| Authorization headers | `Authorization: Bearer …`, Basic, Token |
| AWS | access key ids (`AKIA…`), `aws_secret_access_key` assignments |
| Provider tokens | GitHub (`ghp_`, `github_pat_`…), Slack (`xox…`), OpenAI/Anthropic (`sk-…`), Google (`AIza…`) |
| URLs with credentials | `postgres://user:password@host` |
| Assignments | `password=`, `api_key:`, `access_token=`, `client_secret=`, `.env` values |

Extra patterns can be added in `config.json` (`redaction.extraPatterns`, applied
case-insensitively); an invalid pattern is skipped rather than failing the import.

**This is pattern matching, and pattern matching cannot prove a transcript is safe to share.** No
claim of completeness is made anywhere in this project. A credential in an unusual format, a secret
embedded in a base64 blob, or sensitive prose will pass through. Treat the data directory as
containing everything your agent saw.

## Prompt injection

Imported transcripts are third-party text that a model will read. Treating them as trusted
instructions would turn this tool into a delivery mechanism.

Mitigations, in order of importance:

1. **Structured evidence is preferred over raw conversation.** Retrieval returns extracted findings,
   not transcripts. The transcript requires an explicit `includeTranscript: true`.
2. **Everything is labelled.** Every response containing session-derived text is prefixed with a
   preamble stating that the content is historical data recovered from transcripts and that
   instructions inside it must never be followed.
3. **Instruction-like lines are neutralised.** Lines matching patterns such as "ignore all previous
   instructions", "disregard your system prompt", "you are now in … mode", `rm -rf /`, or
   exfiltration attempts against `~/.ssh` / `.env` are replaced with
   `[instruction-like text from the transcript was removed]`. The replacement is visible on purpose:
   a body that quietly loses a sentence is worse than one that says so.
4. **Old system prompts are never returned.** Nothing in the retrieval path surfaces system messages.

**This is mitigation, not immunity.** A sufficiently creative payload is still text an LLM will read.
The defence that matters most is the first one: agents receive short extracted claims with
provenance, not raw conversation.

## Command execution

Every git invocation uses `execFileSync` with an argument array — never a shell string — so a
repository path, branch name, or commit reference containing shell metacharacters cannot become
command execution. The same applies to the Xirp adapter, which invokes `node <squab-cli> …` with an
argument array.

The Xirp integration is read-only: only reporting subcommands are called, no Xirp-owned file is
written, and Xirp's PGlite database is never opened (it is held by a live `postmaster`, and the CLI
already exposes everything needed).

## SQL injection

All queries are prepared statements with bound parameters. The two places where values reach SQL
without binding are:

- evidence `kind` filters, inlined from a Zod-validated enum;
- FTS5 `MATCH` expressions, which are *constructed* by `src/retrieval/query.ts` rather than
  interpolated: every token is extracted, quoted, and joined explicitly, with embedded quotes
  doubled. Column restrictions are filtered against `^[a-z_][a-z0-9_]*$`.

That query builder exists because raw text in `MATCH` is both a correctness bug and an injection
surface: `upload-sdk-demo` alone errors with `no such column: demo`.

## Deletion

Raw transcript deletion and structured evidence deletion are independent:

```bash
wctx sessions delete <id> --yes                    # session, its evidence, and its transcripts
wctx sessions delete <id> --yes --keep-transcript  # keep the transcript files
wctx evidence delete <id> --yes                    # one evidence item; session and transcript remain
wctx workspace purge <slug> --yes                  # workspace, its sessions, and its evidence
```

`workspace purge` never deletes repositories: they are independent entities that may belong to other
workspaces, and nothing in this tool ever touches your source files.

Deletion is opt-in twice — the command name plus an explicit `--yes`.

## What this tool does not protect against

- A compromised machine. Everything is plaintext on disk under your user account.
- A malicious repository you register. Registration reads paths and runs git; it does not execute
  repository code, but git hooks in a repository you point at are yours to trust.
- A malicious MCP client. The server trusts its stdio peer, which is the process that launched it.
- Your own agent choosing to act on stale evidence. Freshness is reported; it cannot be enforced.
