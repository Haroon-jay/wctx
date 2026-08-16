#!/usr/bin/env tsx
/**
 * `pnpm demo:setup`
 *
 * Creates the synthetic demo repositories and registers them as a workspace with directional
 * relations. Deterministic, offline, and no credentials: it starts by deleting and recreating its
 * own directory so a second run produces exactly the first run's state.
 *
 * Everything lands under /tmp/workspace-evidence-demo (override with WCTX_DEMO_ROOT), including a
 * private data directory, so the developer's real ~/.workspace-evidence is never touched.
 */
import { addRelation } from '../src/catalog/relations.js';
import { addRepository } from '../src/catalog/repositories.js';
import { createWorkspace, getWorkspaceBySlug } from '../src/catalog/workspaces.js';
import { openContext } from '../src/db/connection.js';
import { createDemoRepositories, DEMO_DATA_DIR, DEMO_ROOT } from './lib/demo-repos.js';

export interface SetupResult {
  root: string;
  dataDir: string;
  repositories: Array<{ slug: string; path: string }>;
}

export function setupDemoWorkspace(options: { quiet?: boolean } = {}): SetupResult {
  const log = (line: string): void => {
    if (options.quiet !== true) process.stdout.write(`${line}\n`);
  };

  log('Creating synthetic demo repositories…');
  const repositories = createDemoRepositories({ fresh: true });
  for (const repository of repositories) {
    log(`  ${repository.slug.padEnd(20)} ${repository.path}`);
  }

  const context = openContext({ dataDir: DEMO_DATA_DIR, create: true });
  try {
    if (getWorkspaceBySlug(context.db, 'docs-platform') === undefined) {
      createWorkspace(context.db, {
        slug: 'docs-platform',
        name: 'Docs Platform',
        description: 'Document management product spanning a UI, a browser SDK, and a service',
      });
    }
    log('\nRegistering the workspace and its repositories…');
    for (const repository of repositories) {
      addRepository(context.db, {
        path: repository.path,
        workspace: 'docs-platform',
        type: repository.type,
        role: repository.role,
        description: repository.description,
        allowNonGit: false,
      });
      log(
        `  wctx repo add ${repository.path} --workspace docs-platform --type ${repository.type}`,
      );
    }

    log('\nDeclaring how they relate…');
    for (const relation of [
      {
        source: 'docs-ui-demo',
        target: 'upload-sdk-demo',
        type: 'uses' as const,
        evidence: 'imports @acme/uploadSdk',
      },
      {
        source: 'upload-sdk-demo',
        target: 'storage-api-demo',
        type: 'calls' as const,
        evidence: 'POST /session/image',
      },
    ]) {
      addRelation(context.db, relation);
      log(`  wctx relation add ${relation.source} ${relation.target} --type ${relation.type}`);
    }
  } finally {
    context.close();
  }

  return {
    root: DEMO_ROOT,
    dataDir: DEMO_DATA_DIR,
    repositories: repositories.map((repository) => ({
      slug: repository.slug,
      path: repository.path,
    })),
  };
}

const isMain = process.argv[1]?.endsWith('create-demo-workspace.ts') === true;
if (isMain) {
  const result = setupDemoWorkspace();
  process.stdout.write(
    `\nDemo workspace ready.\n` +
      `  repositories: ${result.root}\n` +
      `  data dir:     ${result.dataDir}\n\n` +
      `Next: pnpm demo\n`,
  );
}
