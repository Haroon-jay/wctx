/**
 * Minimal MCP client over stdio, for manual verification of the wire protocol.
 *
 * The tool handlers are unit tested directly (tests/integration/mcp-tools.test.ts); this exercises
 * the parts those tests cannot: the JSON-RPC handshake, schema conversion, resource listing, and
 * the guarantee that nothing but protocol traffic reaches stdout.
 *
 * Usage:
 *   WORKSPACE_EVIDENCE_HOME=/tmp/wctx-demo node scripts/mcp-probe.mjs [repositoryPath]
 *
 * For a full interactive client, use the official inspector instead:
 *   npx @modelcontextprotocol/inspector wctx mcp
 */
import { spawn } from 'node:child_process';

const repositoryPath = process.argv[2] ?? process.cwd();

const child = spawn('pnpm', ['exec', 'tsx', 'src/cli/index.ts', 'mcp'], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buffer = '';
const pending = new Map();
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line === '') continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error('NON-JSON ON STDOUT:', line.slice(0, 200));
      continue;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});
child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

let nextId = 1;
const send = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
const notify = (method, params) =>
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);

const init = await send('initialize', {
  protocolVersion: '2026-07-28',
  capabilities: {},
  clientInfo: { name: 'probe', version: '1.0.0' },
});
console.log(
  '=== initialize:',
  JSON.stringify({
    protocolVersion: init.result?.protocolVersion,
    serverInfo: init.result?.serverInfo,
    capabilities: Object.keys(init.result?.capabilities ?? {}),
    hasInstructions: typeof init.result?.instructions === 'string',
  }),
);
notify('notifications/initialized', {});

const tools = await send('tools/list', {});
console.log('=== tools/list:', tools.result?.tools?.map((t) => t.name).join(', '));
console.log(
  '=== schema of search_session_evidence:',
  JSON.stringify(
    tools.result?.tools?.find((t) => t.name === 'search_session_evidence')?.inputSchema,
  ).slice(0, 300),
);

const resources = await send('resources/list', {});
console.log(
  '=== resources/list:',
  resources.result?.resources?.length,
  'resources',
  resources.result?.resources
    ?.slice(0, 3)
    .map((r) => r.uri)
    .join(', '),
);

const templates = await send('resources/templates/list', {});
console.log(
  '=== templates:',
  templates.result?.resourceTemplates?.map((t) => t.uriTemplate).join(', '),
);

const overview = await send('tools/call', {
  name: 'workspace_overview',
  arguments: { currentPath: repositoryPath },
});
console.log('=== workspace_overview (first 700 chars):');
console.log(overview.result?.content?.[0]?.text?.slice(0, 700));

const search = await send('tools/call', {
  name: 'search_session_evidence',
  arguments: {
    query: 'Has document upload expiration been investigated?',
    currentPath: repositoryPath,
    limit: 2,
  },
});
console.log('=== search_session_evidence (first 1200 chars):');
console.log(search.result?.content?.[0]?.text?.slice(0, 1200));

const bad = await send('tools/call', {
  name: 'get_evidence',
  arguments: { evidenceId: 'ev_nope' },
});
console.log(
  '=== error path:',
  JSON.stringify({ isError: bad.result?.isError, text: bad.result?.content?.[0]?.text }),
);

const badInput = await send('tools/call', {
  name: 'search_session_evidence',
  arguments: { query: '' },
});
console.log(
  '=== validation path:',
  JSON.stringify(badInput.result?.content?.[0]?.text ?? badInput.error).slice(0, 200),
);

const [firstRepo] =
  resources.result?.resources?.filter((r) => r.uri.startsWith('wctx://repository/')) ?? [];
const res = await send('resources/read', { uri: firstRepo?.uri ?? 'wctx://workspace/unknown' });
console.log(
  '=== resources/read repository (first 300 chars):',
  res.result?.contents?.[0]?.text?.slice(0, 300),
);

child.kill('SIGTERM');
setTimeout(() => process.exit(0), 300);
