import type { Command } from 'commander';
import {
  createWorkspace,
  listWorkspaces,
  purgeWorkspace,
  requireWorkspace,
  workspaceStats,
} from '../../catalog/workspaces.js';
import { listRepositories } from '../../catalog/repositories.js';
import { listRelations } from '../../catalog/relations.js';
import { bold, dim, heading, keyValues, printJson, println, table } from '../output.js';
import { withContext, type Exec } from '../runtime.js';

export function registerWorkspaceCommands(program: Command, exec: Exec): void {
  const workspace = program
    .command('workspace')
    .description('manage workspaces (groups of related repositories)');

  workspace
    .command('create')
    .argument('<slug>', 'lowercase slug, e.g. docs-platform')
    .option('--name <name>', 'display name (defaults to the slug)')
    .option('--description <text>', 'one-line description')
    .description('create a workspace')
    .action((slug: string, options: { name?: string; description?: string }) => {
      exec((global) =>
        withContext(global, (context) => {
          const created = createWorkspace(context.db, {
            slug,
            ...(options.name === undefined ? {} : { name: options.name }),
            ...(options.description === undefined ? {} : { description: options.description }),
          });
          if (global.json) {
            printJson(created);
            return;
          }
          println(`Created workspace ${bold(created.slug)}`);
          println(dim(`  Add repositories: wctx repo add <path> --workspace ${created.slug}`));
        }),
      );
    });

  workspace
    .command('list')
    .description('list workspaces with counts')
    .action(() => {
      exec((global) =>
        withContext(global, (context) => {
          const workspaces = listWorkspaces(context.db).map((item) => ({
            ...item,
            stats: workspaceStats(context.db, item.id),
          }));
          if (global.json) {
            printJson(workspaces);
            return;
          }
          heading(`Workspaces (${workspaces.length})`);
          table(
            ['SLUG', 'NAME', 'REPOS', 'SESSIONS', 'EVIDENCE', 'UNCHECKED', 'STALE'],
            workspaces.map((item) => [
              item.slug,
              item.name,
              String(item.stats.repositories),
              String(item.stats.sessions),
              String(item.stats.evidence),
              String(item.stats.uncheckedEvidence),
              String(item.stats.staleEvidence),
            ]),
          );
        }),
      );
    });

  workspace
    .command('show')
    .argument('<slug>')
    .description('show a workspace, its repositories, and its relation topology')
    .action((slug: string) => {
      exec((global) =>
        withContext(global, (context) => {
          const found = requireWorkspace(context.db, slug);
          const stats = workspaceStats(context.db, found.id);
          const repositories = listRepositories(context.db, { workspaceId: found.id });
          const relations = listRelations(context.db, { workspaceRef: found.slug });

          if (global.json) {
            printJson({ workspace: found, stats, repositories, relations });
            return;
          }

          heading(found.name);
          keyValues([
            ['slug', found.slug],
            ['description', found.description],
            ['repositories', String(stats.repositories)],
            ['sessions', String(stats.sessions)],
            ['evidence', String(stats.evidence)],
            ['unchecked evidence', String(stats.uncheckedEvidence)],
            ['known stale', String(stats.staleEvidence)],
            ['open questions', String(stats.unresolvedQuestions)],
          ]);

          println();
          println(bold('Repositories'));
          table(
            ['SLUG', 'TYPE', 'PATH'],
            repositories.map((repo) => [repo.slug, repo.repositoryType, repo.path]),
          );

          println();
          println(bold('Relations'));
          table(
            ['SOURCE', 'TYPE', 'TARGET'],
            relations.map((relation) => [relation.sourceSlug, relation.type, relation.targetSlug]),
          );
        }),
      );
    });

  workspace
    .command('purge')
    .argument('<slug>')
    .option('--yes', 'skip the confirmation prompt', false)
    .description('delete a workspace and the sessions and evidence captured in it')
    .action((slug: string, options: { yes: boolean }) => {
      exec((global) =>
        withContext(global, (context) => {
          const found = requireWorkspace(context.db, slug);
          const stats = workspaceStats(context.db, found.id);
          // Deletion is destructive and irreversible, so it is opt-in twice: the command name and
          // an explicit --yes.
          if (!options.yes) {
            println(
              `This deletes workspace ${bold(found.slug)} with ${stats.sessions} session(s) and ` +
                `${stats.evidence} evidence item(s). Registered repositories are kept.`,
            );
            println(`Re-run with ${bold('--yes')} to confirm.`);
            process.exitCode = 1;
            return;
          }
          const result = purgeWorkspace(context.db, found.slug);
          if (global.json) {
            printJson(result);
            return;
          }
          println(
            `Purged ${bold(result.workspace)}: ${result.removedSessions} session(s), ` +
              `${result.removedEvidence} evidence item(s), ${result.removedMemberships} membership(s).`,
          );
        }),
      );
    });
}
