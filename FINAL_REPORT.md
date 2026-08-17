# Final report

Workspace Evidence 0.1.0, built 2026-08-13 → 2026-08-17.

**The prototype's thesis works:** a completed coding session in one repository becomes structured,
sourced evidence, and a fresh session in a related repository retrieves and verifies it through MCP —
with no transcript pasted anywhere. Verified against fixtures, against a synthetic three-repository
demo, and against a real live Xirp session.

10 commits, 50 source files (~10.5k lines), 13 test files (~3.5k lines), 168 tests, 14 docs.

---

## What works

### Catalog
Workspaces above repositories with many-to-many membership. Repositories registered by git root and
deduplicated on realpath, so the same checkout cannot register twice through a symlink or a
subdirectory. Directional typed relations, traversed in **both** directions for retrieval with depth
and direction recorded. `findRepositoryForPath` with longest-prefix matching turns a session's `cwd`
into a repository attribution, and a nested repository wins over its parent.

### Session import
Three adapters behind one interface. `generic-jsonl` accepts header+messages JSONL, bare message
lines, or a single JSON document, with lenient field aliasing; one malformed record loses that record,
not the import. `claude-code` reads `~/.claude/projects/**/*.jsonl` directly, pairs `tool_use` with
`tool_result`, turns failed results into error events, and skips subagent sidechain traffic. `xirp` is
a real adapter over the read-only CLI at `$CHIRP_SQUAB_PATH`, with both response schemas pinned.

Cross-repository attribution is the load-bearing part: every event path is mapped back to whichever
registered repository contains it and linked with a role, so a session that ran in `docs-ui` is
findable from `upload-sdk` because it read a file there. Paths are stored repository-relative.

### Evidence extraction
Deterministic extraction (files, commands, searches, errors, timestamps, branch, commits) always
works and needs no model. Structured evidence comes from an agent via `finalize_session`, a fixture,
or a documented-but-unimplemented LLM extractor. There is deliberately no heuristic that infers
findings from transcript prose.

### Search
FTS5 candidate generation with per-column bm25 weights and 6× over-fetch, then additive ranking over
workspace topology, relation distance and direction, file and symbol overlap, freshness, confidence,
recency decay, and kind. Every weight lives in one config object; every contribution emits a
human-readable reason. Scope is a filter, not a score.

### MCP
Seven tools, one of which writes, ordered for progressive disclosure, plus resources and templates.
Verified end to end against a real JSON-RPC handshake: `initialize` (protocol 2025-11-25,
capabilities `tools` + `resources`, instructions present), `tools/list` with generated JSON Schema,
`resources/list`, `resources/templates/list`, tool calls, error paths, validation paths, and
`resources/read`. Nothing but protocol traffic reaches stdout.

### Git provenance and freshness
Source commit, branch, and **per-repository HEAD** captured at import. `verify_finding_freshness`
diffs referenced files between the source commit and HEAD, returning `current`, `possibly_stale`,
`stale`, or `unknown`. Verdicts are cached and feed ranking.

### Demo
`pnpm demo` — five beats, deterministic, offline, no credentials, own data directory.

### Web UI
**Not built.** Cut deliberately; see Known limitations.

---

## Xirp findings

Full evidence with reproduction commands: [`docs/research/xirp.md`](docs/research/xirp.md).

### Confirmed
- Xirp publishes `CHIRP_SQUAB_PATH` to every session process, and that CLI exposes two read-only,
  versioned, explicitly harness-agnostic commands: `--session-history`
  (`squab.session-history/v2`) and `session-parse` (`squab.session-parsed/v1`).
- **Xirp does not own the transcript.** The harness does; the manifest's `currentPath` points at it.
  For the `claude` harness that is `~/.claude/projects/<slug>/<id>.jsonl`.
- Two distinct ids exist. The Xirp session id survives harness moves and forks; the harness id
  identifies only the latest leg. We store the Xirp id as `externalId`.
- Repository attribution is available from three independent sources (manifest `cwd`, per-record
  `cwd`, and the process environment).
- Tool calls and file operations are recoverable per message, so deterministic extraction needs no
  model.
- Everything needed is readable without mutating any Xirp state. Xirp's PGlite database is never
  opened — it is held by a live `postmaster`, and the CLI already exposes everything.

### Likely
- Session completion is available via harness lifecycle hooks (`squab hook-capabilities claude`
  reports `stop: true`, and `squab hook-script` emits an installable script). Not exercised, because
  installing one mutates harness configuration.
- Xirp delegates MCP configuration to the underlying harness: no `squab mcp-*` command exists and
  `$CHIRP_HOME/settings.json` has no MCP section.

### Unknown
- Schema stability across Xirp versions. Only 0.12.1 was observed.
- Whether `codex` / `gemini` ParsedSession messages are shaped identically. Only `claude` was
  installed.
- Whether the Xirp GUI exposes MCP configuration elsewhere.

### Adapter limitations and the live test
The adapter pins both schema strings and raises `AdapterSchemaMismatch` rather than guessing.

Testing it against a **real** session rather than a fixture found a bug that fixtures could not:
`--session-history <id>` returns a *third* shape (`kind: "manifest"` with a single nested manifest
carrying its own `squab.session-manifest/v2` schema). The adapter handled only the list form, and
because `manifests` defaulted to `[]` the payload *passed* validation while yielding nothing — so it
silently fell back to the ParsedSession path, which carries no working directory. A real import
therefore produced no repository, no branch, and no commit. Fixed, with the real payload shapes
captured as a scrubbed regression fixture.

Verified after the fix, importing this build's own session: repository `workspace-evidence`, workspace
`tooling`, branch `master`, commit `042d798`, title from the harness `ai-title`, 641 messages, 284
events. Deterministic extraction was accurate — 108 writes, 9 edits, 153 commands, 7 errors, 1 read,
and the single read is correct because that session used Bash for most file inspection.

### Manual fallback
If the Xirp CLI is unavailable, `wctx sessions import <path-to-harness-transcript>` reads the harness
file directly via the Claude Code adapter, and any agent that can emit JSONL is covered by the generic
importer.

---

## Commands

```bash
pnpm install
pnpm test        # 168 tests
pnpm build
pnpm demo        # five-beat walkthrough, no credentials
pnpm eval        # retrieval + freshness evaluation
wctx doctor
wctx mcp
wctx mcp-info    # tool surface + client config snippets
```

`wctx web` does not exist — the web UI was cut.

## Test results

```text
$ pnpm test
 Test Files  10 passed (10)
      Tests  168 passed (168)
```

No skipped tests, no flakes. Unit tests cover path normalization, slug validation, FTS query
escaping, ranking, redaction, adapter normalization, the Xirp payload shapes, and migrations.
Integration tests run against real SQLite databases and real git repositories in temp directories.

```text
$ pnpm typecheck   # tsc --noEmit, strict — clean
$ pnpm lint        # oxlint — clean
$ pnpm build       # tsc -p tsconfig.build.json — clean
```

## Evaluation results

Measured, not estimated. Full data: [`docs/evaluation-results.json`](docs/evaluation-results.json);
methodology and limitations: [`docs/evaluation.md`](docs/evaluation.md).

Corpus: 3 repositories in one workspace plus an unrelated 4th in a second workspace, 12 sessions, 28
evidence items, 15 queries, 3 rewritten files affecting 8 items, 2 contradicting pairs.

| Configuration | top-1 | top-5 | MRR | repo attribution | unrelated results/query | median latency | median response |
|---|---|---|---|---|---|---|---|
| A. plain FTS5 | 0.73 | 1.00 | 0.839 | 0.93 | 0.20 | 1.86 ms | 4.3 KB |
| B. + workspace | 0.73 | 1.00 | 0.836 | 0.93 | 0.00 | 1.71 ms | 4.5 KB |
| C. shipped | 0.73 | 1.00 | 0.867 | 1.00 | 0.00 | 1.62 ms | 5.0 KB |

Freshness: 8/8 expected-stale items detected, 0 misclassified.

**The honest read:** this corpus is not hard enough to differentiate hit-rate — plain FTS5 finds the
right item just as often. What the topology measurably bought was ordering precision, exact repository
attribution, and zero context pollution from an unrelated product. A harder corpus with near-duplicate
findings is the experiment that would settle whether it helps *find* rather than only *order*.

## Known limitations

Full list: [`KNOWN_LIMITATIONS.md`](KNOWN_LIMITATIONS.md). The ones that would matter first in real
use:

1. **No automatic finalization.** Evidence exists only when an agent calls `finalize_session` or a
   human runs `wctx sessions finalize`. This is the single largest gap between prototype and useful
   tool.
2. **Retrieval is keyword-shaped.** A fully paraphrased query with no lexical overlap can miss.
3. **Freshness is not verification.** It answers "did the referenced files change?", never "is this
   claim still true". A behaviour change in an untouched file is invisible; a behaviour-preserving
   rename reports stale.
4. **Relations are declared, not inferred.** An undeclared relation is invisible to ranking.
5. **Redaction is best-effort pattern matching**, and prompt-injection handling is mitigation, not
   immunity.
6. **Xirp verified against one version and one harness.**
7. **No web UI.**
8. **Single-user, single-machine.** No auth, no multi-tenancy, no sync. A workspace is not a security
   boundary.

## Security notes

Where data is stored: `~/.workspace-evidence/` (or `$WORKSPACE_EVIDENCE_HOME`, or `--data-dir`) —
SQLite database, raw transcripts, redacted transcripts, config. OS home-directory permissions; no
encryption at rest.

What leaves the machine: **nothing**. No cloud, no account, no telemetry, no analytics, no embedding
API, no transcript upload. `grep -rn "fetch(\|https://" src/` returns no request to any service, and
the entire runtime dependency list is `@modelcontextprotocol/server`, `better-sqlite3`, `commander`,
`zod`. The only outbound capability in the design is the optional LLM extractor, which is not
implemented.

Handling of sensitive data: a warning before any raw transcript is stored; a redacted copy written
alongside and served exclusively; independent deletion of transcripts and evidence; git invoked with
argument arrays only; FTS5 queries constructed rather than interpolated. Details:
[`docs/security.md`](docs/security.md).

## Commit summary

| Commit | Milestone |
|---|---|
| `61b0b4c` | Mission, constraints, and research: Xirp (read-only, CONFIRMED/LIKELY/UNKNOWN), MCP, Backstage, ten competitors |
| `41ea987` | TypeScript scaffold, SQLite schema with three FTS5 indexes, migration runner, `wctx init` / `doctor` |
| `0c96863` | Catalog: workspaces, realpath-deduplicated repositories, directional relations, FTS query builder |
| `0b23865` | Session adapters, deterministic extraction, cross-repository attribution, transcript storage with redaction |
| `82a4264` | Evidence model, extractor providers, FTS5 retrieval with explainable ranking, `wctx search` |
| `726a1ae` | MCP server (7 tools, resources) and git freshness; fixed per-repository provenance and stopword false positives |
| `36cd278` | `pnpm demo`: deterministic five-beat cross-repository handoff |
| `042d798` | Evaluation: 3 configurations × 15 queries, freshness scoring, honest limitations |
| `944ef6a` | Xirp single-manifest shape fix, found by importing a real session |
| `0e81ff7` | Withhold the caller's own session from search (adopted from DeepSeek Harness review) |

Every commit passes `pnpm typecheck` and `pnpm test`. No backdating, no empty commits, no finished
work split into invented history. Migration 001 was edited twice during the build because no database
had been released; from 0.1.0 onward, schema changes add a new numbered migration.

## Next five issues

1. **Automatic session finalization via a harness `stop` hook.** `squab hook-capabilities claude`
   confirms `stop` support and `squab hook-script` emits an installable script. Needs: an opt-in
   `wctx hooks install` that writes the harness settings fragment, a local receiver, and a
   finalization prompt. The hard part is deciding what to record without an LLM in the loop —
   probably: always capture deterministic activity, and prompt the agent once for findings.
2. **A harder evaluation corpus.** 60+ evidence items across 6 repositories with deliberately
   near-duplicate findings, plus paraphrase-only queries. Until this exists, the claim about topology
   improving retrieval stays limited to ordering and precision.
3. **Conflict detection and supersession suggestions.** The schema supports `contradicts` and
   `superseded`; nothing populates them. Two sessions disagreeing about the same file and symbol is
   detectable and high-value. Start with exact file+symbol collisions and opposing sentiment, surfaced
   for human confirmation rather than applied automatically.
4. **Xirp adapter hardening, plus a DeepSeek Harness adapter.** Verify across Xirp versions and the
   `codex` / `gemini` harnesses. DSH's JSONL header is close to our own convention but needs zstd
   frame decoding and packed-chunk-row support; its persistence root is deployment-configured, so
   discovery needs config rather than a guessed path.
5. **Backstage / Portal `catalog-info.yaml` import** behind the existing `CatalogProvider` seam. The
   offline version (parse descriptors found in registered repositories) needs no server or token; the
   gap is that Backstage stores source locations rather than local checkouts, so a path mapping is
   still required.
