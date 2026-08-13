import type { Command } from 'commander';
import {
  addRepository,
  listRepositories,
  listWorkspacesForRepository,
  removeRepository,
  repositoryExistsOnDisk,
  requireRepository,
} from '../../catalog/repositories.js';
import { listRelations, relatedRepositories } from '../../catalog/relations.js';
import { requireWorkspace } from '../../catalog/workspaces.js';
import { headCommit, currentBranch, shortCommit } from '../../git/repository.js';
import { RepositoryTypeSchema } from '../../catalog/types.js';
import { bold, dim, heading, keyValues, printJson, println, table, yellow } from '../output.js';
import { withContext, type Exec } from '../runtime.js';

export function registerRepoCommands(program: Command, exec: Exec): void {
  const repo = program.command('repo').description('register and inspect repositories');

  repo
    .command('add')
    .argument('<path>', 'path to the repository (or any directory inside it)')
    .option('--workspace <slug>', 'add the repository to this workspace')
    .option('--slug <slug>', 'override the derived slug')
    .option('--name <name>', 'display name')
    .option('--description <text>', 'one-line description')
    .option('--type <type>', `repository type: ${RepositoryTypeSchema.options.join(' | ')}`)
    .option('--role <role>', 'role within the workspace, e.g. ui, sdk, backend')
    .option('--allow-non-git', 'register a directory that is not a git repository', false)
    .description('register a repository (the git root is registered, not a subdirectory)')
    .action(
      (
        path: string,
        options: {
          workspace?: string;
          slug?: string;
          name?: string;
          description?: string;
          type?: string;
          role?: string;
          allowNonGit: boolean;
        },
      ) => {
        exec((global) =>
          withContext(global, (context) => {
            const result = addRepository(context.db, {
              path,
              allowNonGit: options.allowNonGit,
              ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
              ...(options.slug === undefined ? {} : { slug: options.slug }),
              ...(options.name === undefined ? {} : { name: options.name }),
              ...(options.description === undefined ? {} : { description: options.description }),
              ...(options.type === undefined
                ? {}
                : { type: RepositoryTypeSchema.parse(options.type) }),
              ...(options.role === undefined ? {} : { role: options.role }),
            });

            if (global.json) {
              printJson(result);
              return;
            }

            const { repository, workspace, alreadyRegistered } = result;
            println(
              alreadyRegistered
                ? `Repository ${bold(repository.slug)} was already registered`
                : `Registered ${bold(repository.slug)}`,
            );
            keyValues([
              ['path', repository.path],
              ['type', repository.repositoryType],
              ['branch', result.git?.branch],
              ['head', shortCommit(result.git?.head)],
              ['remote', repository.gitRemote],
              ['workspace', workspace?.slug],
            ]);
            if (result.git === undefined) {
              println(
                yellow('  note') +
                  ' not a git repository — provenance and freshness checks will be limited',
              );
            }
          }),
        );
      },
    );

  repo
    .command('list')
    .option('--workspace <slug>', 'only repositories in this workspace')
    .description('list registered repositories')
    .action((options: { workspace?: string }) => {
      exec((global) =>
        withContext(global, (context) => {
          const workspace =
            options.workspace === undefined
              ? undefined
              : requireWorkspace(context.db, options.workspace);
          const repositories = listRepositories(
            context.db,
            workspace === undefined ? {} : { workspaceId: workspace.id },
          );

          if (global.json) {
            printJson(
              repositories.map((repository) => ({
                ...repository,
                workspaces: listWorkspacesForRepository(context.db, repository.id).map(
                  (w) => w.slug,
                ),
                existsOnDisk: repositoryExistsOnDisk(repository),
              })),
            );
            return;
          }

          heading(
            workspace === undefined
              ? `Repositories (${repositories.length})`
              : `Repositories in ${workspace.slug} (${repositories.length})`,
          );
          table(
            ['SLUG', 'TYPE', 'WORKSPACES', 'PATH'],
            repositories.map((repository) => [
              repositoryExistsOnDisk(repository)
                ? repository.slug
                : `${repository.slug} ${yellow('(missing)')}`,
              repository.repositoryType,
              listWorkspacesForRepository(context.db, repository.id)
                .map((w) => w.slug)
                .join(', ') || dim('—'),
              repository.path,
            ]),
          );
        }),
      );
    });

  repo
    .command('show')
    .argument('<repo>', 'slug, id, or path')
    .option('--depth <n>', 'relation traversal depth', '2')
    .description('show a repository, its workspaces, and its related repositories')
    .action((ref: string, options: { depth: string }) => {
      exec((global) =>
        withContext(global, (context) => {
          const repository = requireRepository(context.db, ref);
          const workspaces = listWorkspacesForRepository(context.db, repository.id);
          const relations = listRelations(context.db, { repositoryRef: repository.slug });
          const depth = Number.parseInt(options.depth, 10);
          const related = relatedRepositories(
            context.db,
            repository.id,
            Number.isNaN(depth) ? 2 : depth,
          );
          const onDisk = repositoryExistsOnDisk(repository);
          const head = onDisk ? headCommit(repository.path) : undefined;
          const branch = onDisk ? currentBranch(repository.path) : undefined;

          if (global.json) {
            printJson({
              repository,
              workspaces,
              relations,
              related: related.map((item) => ({
                slug: item.repository.slug,
                depth: item.depth,
                direction: item.direction,
                viaTypes: item.viaTypes,
              })),
              git: { head, branch, existsOnDisk: onDisk },
            });
            return;
          }

          heading(repository.name);
          keyValues([
            ['slug', repository.slug],
            ['type', repository.repositoryType],
            ['path', onDisk ? repository.path : `${repository.path} ${yellow('(missing)')}`],
            ['branch', branch],
            ['head', shortCommit(head)],
            ['remote', repository.gitRemote],
            ['description', repository.description],
            ['workspaces', workspaces.map((w) => w.slug).join(', ') || undefined],
          ]);

          println();
          println(bold('Declared relations'));
          table(
            ['SOURCE', 'TYPE', 'TARGET'],
            relations.map((relation) => [relation.sourceSlug, relation.type, relation.targetSlug]),
          );

          println();
          println(bold(`Related repositories (depth ≤ ${Number.isNaN(depth) ? 2 : depth})`));
          table(
            ['SLUG', 'DEPTH', 'DIRECTION', 'VIA'],
            related.map((item) => [
              item.repository.slug,
              String(item.depth),
              item.direction,
              item.viaTypes.join(', ') || dim('—'),
            ]),
          );
        }),
      );
    });

  repo
    .command('remove')
    .argument('<repo>', 'slug, id, or path')
    .option('--yes', 'confirm removal', false)
    .description('unregister a repository (files on disk are never touched)')
    .action((ref: string, options: { yes: boolean }) => {
      exec((global) =>
        withContext(global, (context) => {
          const repository = requireRepository(context.db, ref);
          if (!options.yes) {
            println(
              `This unregisters ${bold(repository.slug)} and its relations. Files on disk are not touched.`,
            );
            println(`Re-run with ${bold('--yes')} to confirm.`);
            process.exitCode = 1;
            return;
          }
          const removed = removeRepository(context.db, repository.slug);
          if (global.json) {
            printJson({ removed: removed.slug });
            return;
          }
          println(`Unregistered ${bold(removed.slug)}`);
        }),
      );
    });
}
