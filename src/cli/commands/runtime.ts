import type { Command } from 'commander';
import { requireWorkspace } from '../../catalog/workspaces.js';
import { verifyEvidenceFreshness, verifyWorkspaceFreshness } from '../../evidence/freshness.js';
import { requireEvidence } from '../../evidence/store.js';
import { runMcpServer } from '../../mcp/server.js';
import { TOOLS } from '../../mcp/tools.js';
import { listResources, RESOURCE_TEMPLATES } from '../../mcp/resources.js';
import {
  bold,
  cyan,
  dim,
  excerpt,
  heading,
  keyValues,
  printJson,
  println,
  table,
  yellow,
} from '../output.js';
import { withContext, type Exec } from '../runtime.js';

export function registerRuntimeCommands(program: Command, exec: Exec): void {
  program
    .command('mcp')
    .description('run the MCP server on stdio (for Claude Code, Codex, and other MCP clients)')
    .action(() => {
      exec(async (global) => {
        // Deliberately not wrapped in withContext: the server owns the connection for its lifetime
        // and closes it on SIGINT/SIGTERM.
        await runMcpServer(global.dataDir === undefined ? {} : { dataDir: global.dataDir });
      });
    });

  program
    .command('mcp-info')
    .description('show the MCP tool surface, resources, and client configuration snippets')
    .action(() => {
      exec((global) =>
        withContext(global, (context) => {
          const resources = listResources(context);
          if (global.json) {
            printJson({
              tools: TOOLS.map((tool) => ({
                name: tool.name,
                title: tool.title,
                readOnly: tool.readOnly,
                description: tool.description,
              })),
              resources,
              resourceTemplates: RESOURCE_TEMPLATES,
            });
            return;
          }

          heading(`MCP tools (${TOOLS.length})`);
          table(
            ['NAME', 'MODE', 'PURPOSE'],
            TOOLS.map((tool) => [
              tool.name,
              tool.readOnly ? dim('read') : yellow('write'),
              excerpt(tool.description, 70),
            ]),
          );

          println();
          heading(
            `Resources (${resources.length} concrete, ${RESOURCE_TEMPLATES.length} templates)`,
          );
          for (const template of RESOURCE_TEMPLATES) {
            println(`  ${cyan(template.uriTemplate)}  ${dim(template.description)}`);
          }

          println();
          heading('Client configuration');
          println(`  ${bold('Claude Code')}`);
          println(`    ${cyan('claude mcp add workspace-evidence -- wctx mcp')}`);
          println();
          println(`  ${bold('Codex / generic MCP client')} (JSON config)`);
          println(
            dim(
              '    { "mcpServers": { "workspace-evidence": { "command": "wctx", "args": ["mcp"] } } }',
            ),
          );
          println();
          println(`  ${bold('Xirp')}`);
          println(
            dim(
              '    Xirp delegates MCP configuration to the underlying harness, so configure it for\n' +
                '    the agent Xirp launches (claude, codex, gemini). See docs/research/xirp.md §9.',
            ),
          );
          println();
          println(`  ${bold('Inspect the server')}`);
          println(`    ${cyan('npx @modelcontextprotocol/inspector wctx mcp')}`);
        }),
      );
    });

  // Freshness verification, exposed on the evidence command group.
  const evidence = program.commands.find((command) => command.name() === 'evidence');
  (evidence ?? program)
    .command('verify')
    .argument('[evidence-id]', 'evidence id; omit with --workspace to verify a whole workspace')
    .option('--workspace <slug>', 'verify every evidence item in this workspace')
    .option('--limit <n>', 'maximum items when verifying a workspace', '200')
    .description('check evidence against the current HEAD of its repository')
    .action((evidenceId: string | undefined, options: { workspace?: string; limit: string }) => {
      exec((global) =>
        withContext(global, (context) => {
          if (evidenceId === undefined && options.workspace === undefined) {
            println('Pass an evidence id, or --workspace <slug> to verify a whole workspace.');
            process.exitCode = 2;
            return;
          }

          if (evidenceId !== undefined) {
            const item = requireEvidence(context.db, evidenceId);
            const result = verifyEvidenceFreshness(context.db, item.id);
            if (global.json) {
              printJson(result);
              return;
            }
            heading(`Freshness: ${result.status}`);
            println(`  ${result.explanation}`);
            println();
            keyValues([
              ['evidence', item.id],
              ['title', excerpt(item.title, 70)],
              ['repository', item.repositorySlug],
              ['source commit', result.sourceCommit?.slice(0, 7)],
              ['current HEAD', result.headCommit?.slice(0, 7)],
              ['files checked', String(result.checkedFiles)],
            ]);
            if (result.changedFiles.length > 0) {
              println();
              println(bold('Changed since the source commit'));
              for (const file of result.changedFiles) println(`  ${file}`);
            }
            if (result.deletedFiles.length > 0) {
              println();
              println(bold('Deleted since the source commit'));
              for (const file of result.deletedFiles) println(`  ${yellow(file)}`);
            }
            return;
          }

          const workspace = requireWorkspace(context.db, options.workspace ?? '');
          const limit = Number.parseInt(options.limit, 10);
          const { results, summary } = verifyWorkspaceFreshness(
            context.db,
            workspace.id,
            Number.isNaN(limit) ? 200 : limit,
          );

          if (global.json) {
            printJson({ workspace: workspace.slug, summary, results });
            return;
          }

          heading(`Verified ${summary.checked} evidence item(s) in ${workspace.slug}`);
          keyValues([
            ['current', String(summary.current)],
            ['needs verification', String(summary.possiblyStale)],
            ['stale', String(summary.stale)],
            ['unknown', String(summary.unknown)],
          ]);

          const notable = results.filter((result) => result.status !== 'current');
          if (notable.length > 0) {
            println();
            println(bold('Items to look at'));
            table(
              ['ID', 'STATUS', 'DETAIL'],
              notable
                .slice(0, 15)
                .map((result) => [
                  result.evidenceId,
                  result.status,
                  excerpt(result.explanation, 80),
                ]),
            );
          }
        }),
      );
    });
}
