---
description: Record what this session learned so a future session in a related repository can find it
---

Record this session's findings using the `finalize_session` MCP tool from wctx.

Pass your own session id as `sessionId` — it is imported automatically if wctx has not seen it yet.

Include only what is worth keeping. Judge that yourself; you know which of this session's facts were
hard-won and which were routine:

- a root cause, especially one that turns out to live in a **different repository** than the symptom
- a decision with a rationale that would not be obvious from reading the diff
- a constraint discovered the hard way — a rate limit, an ordering requirement, a rejected approach
- a question left unresolved, together with what was ruled out
- a surprise: behaviour that contradicted the code's apparent intent

For each item set `repository` to the repository the finding is **about** (often not the one being
edited) and attach the `files` and `symbols` it concerns, with line numbers where you know them. That
provenance is what makes the finding verifiable and retrievable later.

Prefer specific, falsifiable statements. "The SDK returns 419 as terminal with no retry" is worth
keeping; "error handling could be improved" is not. Skip routine work, anything already obvious from
the code, and anything that will be stale within a day.

If nothing meets that bar, say so plainly and record nothing rather than padding the store.

Then tell me, in two lines, what you recorded and what you deliberately left out.
