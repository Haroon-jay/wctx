# 0003 — Use `@modelcontextprotocol/server` v2, deviating from the requirements

Date: 2026-08-13
Status: accepted

## Context

The requirements (§11) lists `@modelcontextprotocol/sdk` as the MCP dependency. The current
official MCP TypeScript quickstart at <https://modelcontextprotocol.io/docs/develop/build-server>
(spec revision `2026-07-28`) instead uses:

```ts
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
```

npm registry, 2026-08-13: `@modelcontextprotocol/server` is at 2.0.0; `@modelcontextprotocol/sdk`
is at 1.30.0.

The requirements also instructs (§9.1) that "the current MCP documentation provides the official
server-building path and should be preferred over old tutorials or copied examples."

## Decision

Depend on `@modelcontextprotocol/server` v2 and follow the documented `registerTool` /
`registerResource` API with Zod input schemas.

## Consequences

- The two instructions in the requirements conflict; we follow the documentation-preference rule and
  record the deviation here rather than silently picking one.
- Zod schemas are shared between the CLI and the MCP layer, so tool input validation and CLI
  argument validation cannot drift.
- If a consumer is pinned to the older SDK, the tool layer is a thin adapter over the service
  layer and can be re-hosted on `@modelcontextprotocol/sdk` without touching business logic.
