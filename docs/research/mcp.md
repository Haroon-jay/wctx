# Research: MCP server implementation path

Research date: 2026-08-13
Primary source: <https://modelcontextprotocol.io/docs/develop/build-server> (spec revision `2026-07-28`)

## Decision: use `@modelcontextprotocol/server`, not `@modelcontextprotocol/sdk`

The requirements recommends `@modelcontextprotocol/sdk`. The current official TypeScript
quickstart uses a different package:

```ts
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const server = new McpServer({ name: "weather", version: "1.0.0" });
```

Registry check (2026-08-13):

| Package | Latest |
|---|---|
| `@modelcontextprotocol/server` | 2.0.0 |
| `@modelcontextprotocol/sdk` | 1.30.0 |

The requirements also states that current MCP documentation "should be preferred over old tutorials or
copied examples". We follow the documentation. See `docs/decisions/0003-mcp-server-package.md`.

## Tool registration shape

```ts
server.registerTool(
  "get_alerts",
  {
    description: "Get weather alerts for a state",
    inputSchema: z.object({
      state: z.string().length(2).describe("Two-letter state code (e.g. CA, NY)"),
    }),
  },
  async ({ state }) => ({ content: [{ type: "text", text: "…" }] }),
);
```

Notes that shaped our implementation:

- `inputSchema` is a Zod object; the handler receives parsed, typed arguments. We reuse the same
  Zod schemas the CLI uses, so validation lives in exactly one place.
- Handlers return `{ content: [{ type: "text", text }] }`. We return compact human-readable text
  plus, where useful, a JSON block — agents parse either, and text keeps token cost predictable.
- Errors are returned as tool results, not thrown, so the agent can recover.

## Transport

```ts
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("… running on stdio");
```

Consequences we must respect:

- **stdout is the protocol.** Any stray `console.log` corrupts the stream. Our logger writes to
  stderr unconditionally, and `wctx mcp` sets the logger to stderr before anything else.
- stdio is the only transport we ship. HTTP transport is a documented stretch goal.

## Server capability model

MCP servers expose three capability kinds: **resources** (file-like readable data), **tools**
(model-invoked functions), and **prompts** (user-selected templates). We ship tools plus
resources; prompts are out of scope for the prototype.

Resource URIs are server-defined, so the requirements scheme is used verbatim:

```text
wctx://workspace/<slug>
wctx://repository/<slug>
wctx://session/<id>
wctx://evidence/<id>
```

## Context-budget guidance applied

The docs emphasise that tool results land in the model's context. Combined with §22 of the
brief, our budgets are:

| Tool | Budget |
|---|---|
| `workspace_overview` | ~1,200–1,800 tokens; caps on repos/sessions/findings listed |
| `search_session_evidence` | 5 results by default, ~200–300 tokens each (body excerpt truncated) |
| `get_evidence` | one full record + provenance |
| `get_session_evidence` | structured items only; `includeTranscript` defaults to `false` |

Progressive disclosure (search → select → full evidence → transcript on explicit request) is a
design rule, not a suggestion: the raw transcript is never returned unless asked for by name.

## Prompt-injection posture

Imported transcripts are untrusted third-party text. Every tool response that contains
session-derived text is wrapped with an explicit provenance/trust preamble telling the model to
treat the content as a historical lead and to verify it against current code, and instruction-like
lines in evidence bodies are neutralised before they reach the model. See `docs/security.md`.

## Validation

Tools are exercised two ways: unit tests that call the registered handlers directly with
schema-validated input, and manual inspection with the MCP inspector
(`npx @modelcontextprotocol/inspector node dist/cli/index.js mcp`).
