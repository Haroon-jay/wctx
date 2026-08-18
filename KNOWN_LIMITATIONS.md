# Known limitations

Honest list. Updated as the build proceeds; nothing here is aspirational.

## Retrieval

- **Keyword-shaped, not semantic.** FTS5 matches tokens. A query with no lexical overlap with the
  stored evidence ("document upload keeps timing out" against evidence that says
  `uploadDocument` / `session expired`) can miss. Structural boosts (workspace, relation,
  file, symbol) partially compensate. Measured in `docs/evaluation.md`; not hidden.
- **Relations are declared, not inferred.** Nothing reads your imports, lockfiles, or OpenAPI
  specs. An unregistered relation is invisible to ranking.
- **Ranking weights are hand-tuned** against a small synthetic corpus. They are a defensible
  starting point, not a learned model.

## Evidence quality

- **Structured evidence is only as good as its source.** The deterministic extractor produces
  metadata (files, tools, commands, errors, timestamps, commits) — it does not invent findings.
  Findings/decisions/questions come from an agent calling `finalize_session`, from a fixture, or
  from the optional LLM extractor. Without one of those, a session contributes provenance and
  activity, not prose.
- **No semantic verification.** Freshness answers "did the referenced files change since the
  source commit?" It cannot tell you whether the *claim* is still true. A refactor that renames a
  file marks evidence stale even if the behaviour is unchanged; a behaviour change inside an
  untouched file will not be caught.
- **No automatic conflict detection.** Two contradicting findings can both be `active`.
  `disputed` / `superseded` statuses and evidence relations exist in the schema but must be set
  deliberately.

## Sessions and adapters

- **Xirp adapter validated against one version and one harness.** Xirp 0.12.1 with the `claude`
  harness. It pins `squab.session-history/v2` and `squab.session-parsed/v1` and fails with a clear
  error on an unknown schema rather than guessing. `codex` / `gemini` message shapes are unverified.
- **No automatic session finalisation.** Xirp can install a harness `stop` hook, but doing so
  mutates harness configuration, so it is opt-in and out of scope for the prototype. Sessions are
  imported and finalised explicitly.
- **Transcript retention.** Claude Code deletes JSONL transcripts older than `cleanupPeriodDays`
  (default 30). We copy transcripts in at import time, but sessions that ended before your first
  import may already be gone.

## Git and freshness

- **`git` must be on PATH**; there is no pure-JS fallback.
- **Freshness needs the source commit to still exist.** Rebased, squashed, or pruned history
  yields `unknown`, not a guess.
- **Uncommitted working-tree changes are not compared.** Freshness is commit-to-HEAD.

## Security

- **Redaction is best-effort pattern matching.** It reduces obvious exposure (API keys, private
  keys, JWTs, authorization headers, AWS/GitHub tokens, password assignments, `.env` values). It
  is not a guarantee that a transcript is safe to share.
- **Prompt-injection defence is mitigation, not immunity.** Evidence returned to agents is
  labelled as untrusted historical data and instruction-like lines are neutralised, but a
  sufficiently creative payload inside a transcript is still text an LLM will read.

## Scale and scope

- **Single-user, single-machine, local.** No auth, no multi-tenancy, no sync, no server.
  The process boundary is the security boundary.
- **Unproven beyond prototype corpus sizes.** SQLite/FTS5 will go much further, but nothing here
  has been measured against a large real corpus.

## Measured rather than assumed

Added after the evaluation (`pnpm eval`, see [`docs/evaluation.md`](docs/evaluation.md)):

- **The topology signals are not proven to improve *recall*.** On the evaluation corpus, plain FTS5
  found the right item in the top five just as often as the shipped configuration. What topology
  measurably improved was ordering (MRR 0.839 → 0.867), repository attribution (0.93 → 1.00), and
  exclusion of unrelated repositories (0.20 → 0.00 results per query). A harder corpus is needed
  before claiming more.
- **The evaluation corpus is written by the same person who wrote the queries.** Shared vocabulary
  inflates every configuration equally; it does not explain the differences between them, but it does
  mean absolute rates are not predictive.
- **Latency figures (1.6–1.9 ms median) are a warm-cache floor** on a 316 KB database, not a benchmark.

## Freshness reporting

- **`unchecked` is not `current`.** A workspace reports unchecked and known-stale counts separately,
  because reporting only the latter made an entirely unverified workspace look clean. Search verifies
  the top few results inline (`retrieval.verifyTopResults`, default 3), so the results an agent
  actually sees carry a verdict — but items further down the list, and items never returned by any
  search, stay unchecked until asked about.
- **Inline verification shells out to git.** It is bounded to already-ranked results and the verdicts
  are cached, so it amortises to zero on repeat, but a first search over cold evidence in a large
  repository pays a few subprocess spawns. Set `retrieval.verifyTopResults` to 0 to disable.

## Prototype-specific

- **No web UI.** The requirements lists it as the first thing to cut, and it was cut in favour of a polished
  CLI, honest documentation, and a reproducible evaluation.
- **Migration 001 was edited twice during the build** rather than superseded, because no database had
  been released. From 0.1.0 onward, schema changes must add a new numbered migration.
- **The optional LLM extractor is not implemented.** The class exists to document what an
  implementation would require; the core product works without it.
- **Automatic session finalization does not exist.** Evidence is recorded only when an agent calls
  `finalize_session` or a human runs `wctx sessions finalize`. The harness `stop` hook that would
  automate it is confirmed to exist but installing one mutates harness configuration, so it was left
  out.

