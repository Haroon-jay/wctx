# Evaluation

Reproduce with `pnpm eval`. Raw output, including every per-query outcome, is written to
[`docs/evaluation-results.json`](evaluation-results.json).

The evaluation exists to answer one question without flattering the project: **does workspace
topology actually improve retrieval, or would plain full-text search do just as well?**

## Headline result

On a synthetic 15-query, 28-evidence-item corpus, the relevant prior session appeared in the top
five for **15 of 15 queries** under every configuration, and was ranked first for **11 of 15**.
Plain FTS5 already achieves that. What the topology signals measurably changed was **precision of
ordering** (MRR 0.839 → 0.867), **repository attribution** (0.93 → 1.00), and **context pollution**:
plain FTS5 returned evidence from an unrelated product in 3 of 15 queries, and the topology-aware
configurations returned none.

That is a narrower claim than "topology makes retrieval better", and it is the one the data
supports.

## Configurations compared

| # | Configuration | What it uses |
|---|---|---|
| A | plain FTS5 | bm25 text relevance only. No boosts, no trust signals, and **no scoping** — topology cannot filter either |
| B | + workspace | A, plus same-repository and same-workspace boosts, plus workspace scoping |
| C | + relations, files, symbols, trust | The shipped configuration: relation distance and direction, file and symbol overlap, freshness, confidence, recency decay, kind |

Configuration A deliberately disables the scope filter (`disableScopeFilter`, a flag that exists
only for this evaluation). Scoping *is* a topology feature; leaving it on would have credited the
baseline with something it does not have.

## Results

Measured 2026-08-17 on the environment recorded in `evaluation-results.json`
(Apple M2 Pro, darwin 25.5.0, Node v24.3.0, SQLite 3.53.4, 316 KB database).

| Configuration | top-1 | top-5 | MRR | repo attribution | unrelated results / query | median latency | median response |
|---|---|---|---|---|---|---|---|
| A. plain FTS5 | 0.73 | 1.00 | 0.839 | 0.93 | **0.20** | 1.75 ms | 4.3 KB |
| B. + workspace | 0.73 | 1.00 | 0.836 | 0.93 | 0.00 | 1.63 ms | 4.5 KB |
| C. + relations, files, symbols, trust | 0.73 | 1.00 | **0.867** | **1.00** | 0.00 | 1.57 ms | 5.0 KB |

Note that B's MRR is fractionally *lower* than A's (0.836 vs 0.839) — within noise on 15 queries.
Repository and workspace boosts alone did not improve ordering on this corpus; what they did was
eliminate unrelated results. The ordering gain in C comes from the file, symbol, and trust signals.

- **top-1 / top-5** — fraction of queries where an expected evidence item was ranked first / in the
  first five.
- **MRR** — mean reciprocal rank of the first expected item.
- **repo attribution** — fraction of queries whose top result is about the same repository as an
  expected item.
- **unrelated results / query** — mean number of returned items belonging to a repository in a
  different workspace with no declared relation. This is the context-pollution measure, and it is
  the clearest difference between the configurations.
- **median response** — serialized size of the compact result payload, i.e. roughly what lands in an
  agent's context window. ~5 KB ≈ 1,250 tokens for five results.

**Source attribution** was complete for 100% of returned results under all three configurations:
every result carried its session id, repository, and commit. That is a property of the data model
rather than of ranking, which is why it does not vary.

## Freshness classification

The corpus rewrites three files after the sessions were captured. Eight evidence items reference
those files.

| Metric | Result |
|---|---|
| Expected-stale items detected | 8 / 8 |
| Misclassified | 0 |

Detection is exact here because the check is mechanical: git either reports a referenced path in the
diff or it does not. The interesting failure modes are the ones this cannot see — see Limitations.

One earlier run reported a "misclassification" that turned out to be a wrong expectation in the
fixture: an item referencing two files, one of them rewritten, was correctly reported
`possibly_stale` while the corpus expected it to be unaffected. The corpus was corrected, not the
code.

## Corpus

Defined in [`tests/fixtures/eval-corpus.json`](../tests/fixtures/eval-corpus.json). Everything in it
is invented; everything in it is invented.

| | Count |
|---|---|
| Repositories | 3 in the workspace under test, plus 1 unrelated distractor repository in a second workspace |
| Sessions | 12 (plus 1 distractor session) |
| Evidence items | 25 (plus 3 distractor items) |
| Queries | 15 |
| Rewritten files | 3, affecting 8 evidence items |
| Conflicting pairs | 2, recorded as `contradicts` and deliberately left unresolved |

Evidence is spread across all three repositories and all seven kinds, with confidences from 0.40 to
0.95 and ages from 3 to 70 days, so the confidence and recency terms have something to act on.

## Methodology

1. Three synthetic git repositories are created with real commit history, registered as one
   workspace with two directional relations. A fourth repository is registered in a second
   workspace with no relations.
2. Twelve sessions are imported through the ordinary import path and finalized through the same
   schemas the MCP write tool uses.
3. Three files are rewritten and committed; every evidence item is then verified for freshness.
4. Each of the 15 queries is run under each configuration, from the repository the query names.
   Every query is executed once to warm statement preparation, then timed. Inline freshness
   verification (`verifyTopResults`) is disabled here: it is a product feature but shells out to git,
   and these figures are meant to measure retrieval rather than subprocess spawning. Freshness
   accuracy is scored separately.
5. Metrics are computed per configuration over identical inputs.

Queries and their expected evidence were written **before** any ranking weight was tuned, and the
weights were not adjusted in response to these numbers.

## Limitations

Stated plainly, because a small synthetic benchmark is easy to over-read.

- **The corpus is small and synthetic.** 28 items and 15 queries. Absolute rates are not predictive
  of a real corpus; the useful signal is the *difference between configurations* on identical data.
- **I wrote both the evidence and the queries.** Shared vocabulary between the two inflates all
  three configurations equally. It does not explain the differences between them, but it does mean
  top-5 = 1.00 says more about the corpus than about the system.
- **The corpus is too easy to differentiate hit-rate.** With three repositories and distinctive
  wording, FTS5 alone finds the right item. A corpus with many near-duplicate findings across more
  repositories would be needed to show whether the topology signals help *find* things rather than
  only *order* them. That is the obvious next experiment.
- **Latency is a floor, not a benchmark.** Warm cache, warm statements, 316 KB database, one
  process. It says the retrieval path is not a bottleneck at this scale; it says nothing about
  100,000 evidence items.
- **Freshness detection is mechanical.** 8/8 measures whether a git diff is read correctly. It does
  not measure whether a *claim* is still true: a behaviour change in an untouched file is invisible,
  and a rename that preserves behaviour is reported as stale. Both are documented in
  [`KNOWN_LIMITATIONS.md`](../KNOWN_LIMITATIONS.md).
- **No semantic queries.** Every query shares at least one lexical token with its target. A purely
  paraphrased query ("document step keeps breaking") is the known FTS5 weakness and is not represented
  here — measuring it would mostly measure my paraphrasing.
- **Conflict handling is not scored.** Two contradicting pairs exist in the corpus and both remain
  active; automatic conflict detection is out of scope, so there is nothing to measure.

## What a fair summary of this looks like

> On a synthetic 15-query multi-repository evaluation, the relevant prior session appeared in the
> top five for 15 of 15 queries and was ranked first for 11 of 15, with a median local retrieval
> latency of 1.6 ms. Adding workspace topology to plain FTS5 left hit-rate unchanged on this corpus
> but improved mean reciprocal rank from 0.839 to 0.867, made repository attribution exact (0.93 →
> 1.00), and eliminated results from unrelated repositories (0.20 → 0.00 per query).

And what it does not look like: any claim about productivity, correctness of the underlying agent, or
comparison to another tool that was not run on this corpus.
