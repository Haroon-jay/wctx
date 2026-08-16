#!/usr/bin/env tsx
/**
 * `pnpm demo` — the whole point of the project in under a minute.
 *
 * The story:
 *   1. Three related repositories, registered as one workspace.
 *   2. A session in docs-ui-demo investigates a document upload failure and discovers the cause is
 *      in upload-sdk-demo. It records findings, a decision, and an open question, then ends.
 *   3. A fresh agent session starts in upload-sdk-demo, knowing nothing, and asks a plain question.
 *   4. It gets the earlier session's evidence, with the source session, repository, commit, files,
 *      and an explanation of why each result was selected.
 *   5. Someone edits the SDK. The freshness check notices and downgrades the evidence.
 *
 * Deterministic, offline, no credentials, no API key. Every step goes through the same code paths
 * the CLI and MCP server use; the `wctx …` lines printed along the way are the equivalent commands.
 */
import { openContext } from '../src/db/connection.js';
import { verifyEvidenceFreshness } from '../src/evidence/freshness.js';
import { listEvidence } from '../src/evidence/store.js';
import { callTool } from '../src/mcp/tools.js';
import { search } from '../src/retrieval/search.js';
import { setupDemoWorkspace } from './create-demo-workspace.js';
import { seedDemoSession } from './seed-demo-session.js';
import { DEMO_DATA_DIR, DEMO_ROOT, evolveUploadSdk } from './lib/demo-repos.js';

const ESC = '[';
const useColor = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const style = (code: string, text: string): string =>
  useColor ? `${ESC}${code}m${text}${ESC}0m` : text;
const bold = (text: string): string => style('1', text);
const dim = (text: string): string => style('2', text);
const cyan = (text: string): string => style('36', text);
const yellow = (text: string): string => style('33', text);
const green = (text: string): string => style('32', text);

const out = (line = ''): void => {
  process.stdout.write(`${line}\n`);
};

function step(number: number, title: string): void {
  out();
  out(bold(`${number}. ${title}`));
  out(dim('─'.repeat(78)));
}

async function main(): Promise<void> {
  out();
  out(bold('Workspace Evidence — cross-repository session context for coding agents'));
  out(dim('Everything below runs locally. No API key, no network, no cloud account.'));

  // -------------------------------------------------------------------------
  step(1, 'A product that spans three repositories');
  const setup = setupDemoWorkspace({ quiet: true });
  out(`  ${cyan('docs-ui-demo')}       ${dim('frontend')}  ${dim('uses →')} upload-sdk-demo`);
  out(
    `  ${cyan('upload-sdk-demo')}          ${dim('sdk')}       ${dim('calls →')} storage-api-demo`,
  );
  out(`  ${cyan('storage-api-demo')}  ${dim('service')}`);
  out();
  out(dim(`  repositories: ${setup.root}`));
  out(dim(`  data dir:     ${setup.dataDir}`));

  // -------------------------------------------------------------------------
  step(2, 'A finished session in docs-ui-demo, imported and finalized');
  const seeded = await seedDemoSession({ quiet: true });
  out();
  out(`  session ${bold(seeded.session.id)} — ${seeded.session.title}`);
  out(
    dim(
      `  ran in ${seeded.session.primaryRepositorySlug} at commit ${seeded.session.startCommit?.slice(0, 7)} ` +
        `· ${seeded.session.messageCount} messages · ${seeded.evidenceCount} evidence items`,
    ),
  );
  out();
  out(dim('  The session also touched upload-sdk-demo, so it is linked to both repositories.'));

  // -------------------------------------------------------------------------
  step(3, 'A fresh session starts in upload-sdk-demo and asks a plain question');
  const question = 'Has the upload session expiration issue already been investigated?';
  out(`  ${dim('$')} ${cyan(`wctx search "${question}" --repo upload-sdk-demo`)}`);
  out();

  const context = openContext({ dataDir: DEMO_DATA_DIR });
  try {
    const response = search(context.db, context.config, {
      query: question,
      repository: 'upload-sdk-demo',
      limit: 3,
    });

    out(
      dim(
        `  ${response.results.length} result(s) · ${response.totalCandidates} candidates · ${response.tookMs}ms · ` +
          `searched upload-sdk-demo plus ${response.origin?.relatedRepositories.length ?? 0} related repositories`,
      ),
    );
    out();

    for (const result of response.results) {
      const { evidence } = result;
      out(`  ${bold(`${result.rank}. ${evidence.title}`)}  ${dim(`[${evidence.kind}]`)}`);
      out(
        `     ${dim('from')} ${evidence.repositorySlug} ${dim('· session')} ${evidence.sessionId} ` +
          `${dim('· commit')} ${evidence.sourceCommit?.slice(0, 7) ?? '—'}` +
          (evidence.confidence === undefined
            ? ''
            : ` ${dim('· confidence')} ${evidence.confidence.toFixed(2)}`),
      );
      for (const reason of result.reasons.slice(0, 3)) out(`     ${cyan('·')} ${reason}`);
      out();
    }

    // -----------------------------------------------------------------------
    step(4, 'The same answer through MCP, which is how an agent actually gets it');
    out(`  ${dim('$')} ${cyan('wctx mcp')}   ${dim('# then the agent calls:')}`);
    out(dim(`  search_session_evidence({ query: "…", currentPath: "${DEMO_ROOT}/upload-sdk-demo" })`));
    out();
    const mcpResult = callTool(context, 'search_session_evidence', {
      query: question,
      currentPath: `${DEMO_ROOT}/upload-sdk-demo`,
      limit: 2,
    });
    for (const line of mcpResult.text.split('\n').slice(0, 14)) out(`  ${dim('│')} ${line}`);
    out(`  ${dim('│ …')}`);

    // -----------------------------------------------------------------------
    step(5, 'Someone edits the SDK, and the evidence stops being trustworthy');
    const target = listEvidence(context.db, { kinds: ['finding'] }).find((item) =>
      item.title.includes('does not retry'),
    );
    if (target === undefined) throw new Error('demo evidence missing');

    const before = verifyEvidenceFreshness(context.db, target.id);
    out(`  ${dim('before:')} ${green(before.status)} — ${before.explanation}`);

    const newCommit = evolveUploadSdk();
    out();
    out(
      dim(
        `  $ git commit -m "wip: retry once after a session expires"   (${newCommit.slice(0, 7)})`,
      ),
    );
    out();

    const after = verifyEvidenceFreshness(context.db, target.id);
    out(`  ${dim('$')} ${cyan(`wctx evidence verify ${target.id}`)}`);
    out(`  ${dim('after: ')} ${yellow(after.status)} — ${after.explanation}`);
    out();
    out(
      dim(
        '  The finding is still a useful lead, but it is no longer current truth — and the agent\n' +
          '  is told so instead of acting on it.',
      ),
    );

    // -----------------------------------------------------------------------
    out();
    out(dim('─'.repeat(78)));
    out(bold('What just happened'));
    out('  A completed session in one repository became structured, sourced evidence,');
    out('  and a fresh session in a related repository retrieved and verified it —');
    out('  without anyone pasting a transcript.');
    out();
    out(dim('  Explore it yourself:'));
    out(dim(`    export WORKSPACE_EVIDENCE_HOME=${DEMO_DATA_DIR}`));
    out(dim('    pnpm dev workspace show docs-platform'));
    out(dim('    pnpm dev search "uploadDocument retry" --repo upload-sdk-demo --explain'));
    out(dim('    pnpm dev sessions show <session-id> --events'));
    out();
  } finally {
    context.close();
  }
}

await main();
