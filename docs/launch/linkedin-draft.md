# LinkedIn draft

## The post

> I've been using Xirp as my coding-agent setup for a while, and I got curious about the layer
> underneath it — not the model, the *context*. What does an agent actually know when it starts?
>
> In my setup I didn't have a Portal-backed context layer available. That turned out to be useful,
> because it made me notice a problem I'd been working around for months without naming it.
>
> A session in one repo would work something out about another. That the bug isn't in the UI, it's in
> the SDK. That the retry belongs one layer down. That nobody ever answered whether a retry can reuse
> an expired session. Then the session ends, and a week later I open a fresh one in that other repo
> and it starts from nothing. My workaround was pasting the old conversation in — which carries no
> provenance, and quietly goes stale the moment the code moves.
>
> So I built a lightweight local thing: **wctx**. It turns finished coding sessions into
> evidence-backed workspace context and serves it to future agents over MCP.
>
> One command at the end of a session:
>
>     wctx capture --summary "traced the upload failure into the SDK" \
>       --finding "SDK swallows the 419 :: returns it as terminal, no retry" \
>       --repo my-sdk --file "src/upload/upload.ts#uploadDocument"
>
> Each finding is attached to the repository it's *about* — usually not the one I was working in —
> with the files, symbols, and the commit it was true at. Later, from a different repo, a fresh agent
> asks a plain question and gets them back, each result explaining why it was selected: "same
> workspace", "docs-ui uses upload-sdk (direct consumer)", "matches symbol uploadDocument".
>
> The part I care most about: it checks whether the code has moved on. Every finding is diffed against
> its source commit, so the agent is told "current", "needs verification", or "stale" — instead of
> being handed a confident claim about code that changed last Tuesday.
>
> Three things I learned building it.
>
> **Provenance is per-repository or it's meaningless.** My first version attached the session's commit
> to every finding. So a finding about the SDK carried the UI's SHA — which doesn't exist in the SDK's
> history — and every cross-repo staleness check silently returned "unknown". The exact case the tool
> existed for, quietly broken. I only found it because I tested against a real session instead of my
> own fixtures.
>
> **My evaluation didn't prove what I wanted.** Plain SQLite full-text search matched my
> relation-aware ranking on hit rate; my test corpus wasn't hard enough to tell them apart. What the
> topology *did* measurably buy was better ordering and — more usefully — zero results leaking in from
> an unrelated project. That's a narrower claim, and it's the one in the README.
>
> **A confident wrong answer is the failure mode worth engineering against.** So freshness returns
> "unknown" rather than guessing, workspace inference stops and asks rather than picking, and there's
> no clever heuristic that infers findings from transcript prose. Anything that would produce
> plausible nonsense didn't get built.
>
> Local-first: SQLite and FTS5, four dependencies, no cloud account, no embeddings, nothing leaves the
> machine.
>
> Your product is rarely one repository. Why should your coding agent's memory be?
>
> Independent experiment, inspired by public ideas from Xirp, Spotify Portal, Backstage, and MCP. Not
> affiliated with Spotify.
>
> [repo link]

## Shorter version

> A session in your UI repo works out that the bug is actually in your SDK. The session ends. Next
> week you open a fresh session in the SDK and that knowledge is gone.
>
> I built **wctx** to fix this for my own setup: one command at the end of a session turns what you
> learned into evidence attached to the repository it's *about*, with the files, symbols, and commit
> it was true at. A fresh session in a related repo retrieves it, is told why each result was
> selected, and is told whether the code has changed since.
>
> SQLite + FTS5, four dependencies, nothing leaves the machine.
>
> Your product is rarely one repository. Why should your coding agent's memory be?
>
> Inspired by public ideas from Xirp, Spotify Portal, Backstage, and MCP. Independent experiment, not
> affiliated with Spotify. [repo link]

## Rules for this post

Say:

- "I didn't have that context layer available in my setup."
- "Inspired by the architecture." / "Independent experiment." / "Not affiliated with Spotify."
- Concrete measured numbers, or none at all.
- The bugs. They're the most credible part of the post — everyone claims a clean build.

Do not say:

- "Spotify Portal is unavailable to everyone." It's a real product, and it's now on the AWS
  Marketplace.
- "Xirp doesn't support Portal."
- "I rebuilt Spotify Portal." Different product: Portal is a hosted, team-scoped catalog with an
  authenticated HTTP MCP endpoint; this is a local stdio server with no account.
- "I invented persistent coding-agent memory." agentmemory, context-router, engram, byterover and
  others got there first — the README compares honestly, and DeepSeek Harness independently shipped a
  session-search subsystem while this was being built.
- Any productivity claim. No "40% faster", no "10x", no "never re-explain your codebase again".

## Before posting

Two judgment calls to make deliberately, not by default:

1. **The Xirp disclosure.** `docs/research/xirp.md` documents another vendor's internals — an
   environment variable, an internal CLI, its schema strings, and its storage backend. All of it is
   observable by running `--help` on software you licensed, no Xirp code is included, and it's
   genuinely useful to other Xirp users. Publishing as-is is defensible; just decide it on purpose,
   since a public map of a shipped product's internal CLI is the sort of thing a vendor may not love.
2. **Who you tell.** Don't cold-message Spotify engineers — unsolicited "look what I built inspired by
   your product" reads as a pitch. Publish it and let it stand. If you want technical engagement, the
   public Backstage community is the on-topic venue, and the thing to lead with is session-derived
   evidence with provenance and staleness — not the catalog, where theirs is far better than mine.

## Accompanying media

A 30–60 second terminal recording, value visible before the 20-second mark:

1. A finished session's findings in repo A. *(0–10s)*
2. A fresh session in repo B — visibly different, no shared context. *(10–15s)*
3. The plain-language question, and the MCP call. *(15–25s)*
4. The result with source session, repository, and commit. *(25–40s)*
5. The freshness verdict flipping to stale after the file changes. *(40–55s)*

`pnpm demo` prints exactly this sequence. Use the synthetic demo repositories — never a real
workspace.
