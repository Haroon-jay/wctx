# LinkedIn draft

## Draft

> I was experimenting with Xirp and got interested in the context layer behind the coding-agent
> experience.
>
> In my setup I didn't have a Portal-backed context layer available, and that exposed a practical
> problem I'd been working around without noticing.
>
> A session in one repository would work out something important about another — that the bug is
> actually in the SDK, that the retry belongs one layer down, that nobody ever answered whether a
> retry can reuse an expired session. Then the session ends. A week later I open a fresh session in
> that other repository and it starts from zero. My workaround was pasting the old conversation in,
> which carries no provenance and silently goes stale.
>
> So I built a small local experiment: it turns finished coding sessions into evidence-backed
> workspace context and exposes it to future agents through MCP.
>
> A session in repo A records findings, decisions, and open questions. Each one is attached to the
> repository it's *about* — usually not the one the session ran in — with the files, symbols, and the
> commit it was true at. A fresh session in repo B asks a plain question and gets them back, each
> result explaining why it was selected: "same workspace", "docs-ui uses upload-sdk (direct consumer)",
> "matches symbol uploadDocument".
>
> Then the part I care most about: it checks whether the code has moved on. Every finding is diffed
> against its source commit, so the agent is told "current", "needs verification", or "stale" instead
> of being handed a confident claim about code that changed last Tuesday.
>
> Two things I learned building it.
>
> First, provenance is per-repository or it's meaningless. My first version attached the session's
> commit to every finding — so a finding about the SDK carried the UI's SHA, which doesn't exist in the
> SDK's history, and every cross-repo staleness check silently returned "unknown". The exact case the
> tool existed for, quietly broken.
>
> Second, my evaluation didn't prove what I wanted. Plain full-text search matched my
> relation-aware ranking on hit-rate; the corpus wasn't hard enough to tell them apart. What the
> topology did measurably buy was ordering precision and, more usefully, zero results leaking in from
> an unrelated product. That's a narrower claim, and it's the one in the README.
>
> Local-first: SQLite and FTS5, no cloud account, no embeddings, four dependencies, nothing leaves the
> machine.
>
> Your product is rarely one repository. Why should your coding agent's memory be?
>
> Independent experiment, inspired by public ideas from Xirp, Spotify Portal, Backstage, and MCP. Not
> affiliated with Spotify.
>
> [repo link]

## Shorter version

> A session in your UI repo works out the bug is actually in your SDK. The session ends. Next week you
> open a fresh session in the SDK and that knowledge is gone.
>
> I built a local MCP server that fixes this for my own setup: finished coding sessions become
> structured evidence attached to the repository they're *about*, with the files, symbols, and commit
> they were true at. A fresh session in a related repo retrieves them, is told why each one was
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
- "Inspired by the architecture."
- "Independent experiment."
- "Not affiliated with Spotify."
- Concrete measured numbers, or none at all.

Do not say:

- "Spotify Portal is unavailable to everyone." (It is a real product, and it is now on the AWS
  Marketplace.)
- "Xirp doesn't support Portal."
- "I rebuilt Spotify Portal." (Different product: Portal is a hosted, team-scoped catalog with an
  authenticated HTTP MCP endpoint. This is a local stdio server with no account.)
- "I invented persistent coding-agent memory." (agentmemory, context-router, engram, byterover, and
  others got there first; the README compares honestly.)
- Any productivity claim. No "40% faster", no "10x", no "never re-explain your codebase again".

## Accompanying media

A 30–60 second terminal recording, value visible before the 20-second mark:

1. A finished session's findings in repo A. *(0–10s)*
2. A fresh session in repo B — visibly different, no shared context. *(10–15s)*
3. The plain-language question, and the MCP call. *(15–25s)*
4. The result with source session, repository, and commit. *(25–40s)*
5. The freshness verdict flipping to stale after the file changes. *(40–55s)*

`pnpm demo` prints exactly this sequence. Use the synthetic demo repositories — never a real
workspace.
