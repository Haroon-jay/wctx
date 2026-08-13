import type { Command } from 'commander';
import { addRelation, listRelations, removeRelation } from '../../catalog/relations.js';
import { RelationTypeSchema } from '../../catalog/types.js';
import { bold, dim, heading, printJson, println, table } from '../output.js';
import { withContext, type Exec } from '../runtime.js';

export function registerRelationCommands(program: Command, exec: Exec): void {
  const relation = program
    .command('relation')
    .description('declare how repositories relate (directional)');

  relation
    .command('add')
    .argument('<source>', 'source repository: slug, id, or path')
    .argument('<target>', 'target repository: slug, id, or path')
    .requiredOption('--type <type>', `one of: ${RelationTypeSchema.options.join(' | ')}`)
    .option('--evidence <text>', 'why this relation exists, e.g. "imports @acme/uploadSdk"')
    .description('add a directional relation, e.g. docs-ui uses uploadSdk')
    .action((source: string, target: string, options: { type: string; evidence?: string }) => {
      exec((global) =>
        withContext(global, (context) => {
          const created = addRelation(context.db, {
            source,
            target,
            type: RelationTypeSchema.parse(options.type),
            ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
          });
          if (global.json) {
            printJson(created);
            return;
          }
          println(
            `Added ${bold(created.sourceSlug)} --${created.type}--> ${bold(created.targetSlug)}`,
          );
          println(
            dim(
              '  Retrieval traverses relations in both directions: evidence found in either ' +
                'repository can surface in the other.',
            ),
          );
        }),
      );
    });

  relation
    .command('list')
    .option('--workspace <slug>', 'only relations where both endpoints are in this workspace')
    .option('--repo <repo>', 'only relations touching this repository')
    .description('list relations')
    .action((options: { workspace?: string; repo?: string }) => {
      exec((global) =>
        withContext(global, (context) => {
          const relations = listRelations(context.db, {
            ...(options.workspace === undefined ? {} : { workspaceRef: options.workspace }),
            ...(options.repo === undefined ? {} : { repositoryRef: options.repo }),
          });
          if (global.json) {
            printJson(relations);
            return;
          }
          heading(`Relations (${relations.length})`);
          table(
            ['SOURCE', 'TYPE', 'TARGET', 'EVIDENCE'],
            relations.map((item) => [item.sourceSlug, item.type, item.targetSlug, item.evidence]),
          );
        }),
      );
    });

  relation
    .command('remove')
    .argument('<source>')
    .argument('<target>')
    .requiredOption('--type <type>', `one of: ${RelationTypeSchema.options.join(' | ')}`)
    .description('remove a relation')
    .action((source: string, target: string, options: { type: string }) => {
      exec((global) =>
        withContext(global, (context) => {
          const removed = removeRelation(
            context.db,
            source,
            target,
            RelationTypeSchema.parse(options.type),
          );
          if (global.json) {
            printJson({ removed });
            return;
          }
          println(removed ? 'Relation removed' : 'No such relation');
          if (!removed) process.exitCode = 3;
        }),
      );
    });
}
