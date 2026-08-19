import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createGitRepo, createTestEnv, tempDir, type TestEnv } from '../helpers/temp.js';
import {
  createWorkspace,
  purgeWorkspace,
  requireWorkspace,
  workspaceStats,
} from '../../src/catalog/workspaces.js';
import {
  addRepository,
  findRepositoryForPath,
  listRepositories,
  listWorkspacesForRepository,
  repositoriesSharingWorkspace,
  requireRepository,
} from '../../src/catalog/repositories.js';
import {
  addRelation,
  listRelations,
  relatedRepositories,
  removeRelation,
} from '../../src/catalog/relations.js';
import { canonicalizePath } from '../../src/git/repository.js';
import { toMatchQuery } from '../../src/retrieval/query.js';

describe('catalog', () => {
  let env: TestEnv;
  let repoParent: string;

  beforeEach(() => {
    env = createTestEnv();
    repoParent = tempDir('wctx-repos-');
  });

  afterEach(() => {
    env.cleanup();
  });

  const addRepo = (name: string, workspace?: string) => {
    const path = createGitRepo(name, { 'README.md': `# ${name}\n` }, { parent: repoParent });
    return addRepository(env.context.db, {
      path,
      allowNonGit: false,
      ...(workspace === undefined ? {} : { workspace }),
    });
  };

  it('creates and retrieves a workspace', () => {
    const created = createWorkspace(env.context.db, {
      slug: 'docs-platform',
      name: 'Docs Platform',
      description: 'Document management product',
    });
    expect(created.id.startsWith('ws_')).toBe(true);

    const found = requireWorkspace(env.context.db, 'docs-platform');
    expect(found).toMatchObject({ slug: 'docs-platform', name: 'Docs Platform' });
    // Resolvable by id as well, because agents pass ids back to us.
    expect(requireWorkspace(env.context.db, created.id).slug).toBe('docs-platform');
  });

  it('rejects duplicate workspace slugs and invalid slugs', () => {
    createWorkspace(env.context.db, { slug: 'docs-platform' });
    expect(() => createWorkspace(env.context.db, { slug: 'docs-platform' })).toThrow(
      /already exists/,
    );
    expect(() => createWorkspace(env.context.db, { slug: 'Docs Platform' })).toThrow();
    expect(() => createWorkspace(env.context.db, { slug: '-bad' })).toThrow();
  });

  it('registers two repositories in a workspace and derives slugs from directory names', () => {
    createWorkspace(env.context.db, { slug: 'docs-platform' });
    const ui = addRepo('docs-ui-demo', 'docs-platform');
    const sdk = addRepo('upload-sdk-demo', 'docs-platform');

    expect(ui.repository.slug).toBe('docs-ui-demo');
    expect(sdk.repository.slug).toBe('upload-sdk-demo');
    expect(ui.alreadyRegistered).toBe(false);
    expect(ui.git?.head).toMatch(/^[0-9a-f]{40}$/);

    const inWorkspace = listRepositories(env.context.db, {
      workspaceId: requireWorkspace(env.context.db, 'docs-platform').id,
    });
    expect(inWorkspace.map((repo) => repo.slug)).toEqual(['docs-ui-demo', 'upload-sdk-demo']);
  });

  it('prevents duplicate canonical paths, including via a subdirectory or a symlink', () => {
    const path = createGitRepo(
      'upload-sdk-demo',
      { 'src/index.ts': 'export {};\n' },
      { parent: repoParent },
    );
    const first = addRepository(env.context.db, { path, allowNonGit: false });

    // Registering the same repository through a subdirectory must resolve to the same git root.
    const second = addRepository(env.context.db, { path: join(path, 'src'), allowNonGit: false });
    expect(second.alreadyRegistered).toBe(true);
    expect(second.repository.id).toBe(first.repository.id);

    // …and through a symlink.
    const linkDir = tempDir('wctx-link-');
    const link = join(linkDir, 'linked-uploadSdk');
    symlinkSync(path, link);
    const third = addRepository(env.context.db, { path: link, allowNonGit: false });
    expect(third.alreadyRegistered).toBe(true);
    expect(third.repository.id).toBe(first.repository.id);

    expect(listRepositories(env.context.db)).toHaveLength(1);
  });

  it('refuses a non-git directory unless allowNonGit is set', () => {
    const plain = join(tempDir('wctx-plain-'), 'not-a-repo');
    mkdirSync(plain, { recursive: true });
    expect(() => addRepository(env.context.db, { path: plain, allowNonGit: false })).toThrow(
      /Not inside a git repository/,
    );
    const forced = addRepository(env.context.db, { path: plain, allowNonGit: true });
    expect(forced.repository.path).toBe(canonicalizePath(plain));
    expect(forced.git).toBeUndefined();
  });

  it('refuses a path that does not exist', () => {
    expect(() =>
      addRepository(env.context.db, { path: '/definitely/not/here', allowNonGit: true }),
    ).toThrow(/does not exist/);
  });

  it('allows one repository in multiple workspaces', () => {
    createWorkspace(env.context.db, { slug: 'alpha' });
    createWorkspace(env.context.db, { slug: 'beta' });
    const shared = addRepo('shared-lib', 'alpha');
    addRepository(env.context.db, {
      path: shared.repository.path,
      workspace: 'beta',
      allowNonGit: false,
    });

    const workspaces = listWorkspacesForRepository(env.context.db, shared.repository.id);
    expect(workspaces.map((w) => w.slug)).toEqual(['alpha', 'beta']);
  });

  it('registers the git root, not the subdirectory the caller happened to name', () => {
    const outer = createGitRepo('outer', { 'a.txt': 'a\n' }, { parent: repoParent });
    const sub = join(outer, 'packages', 'inner');
    mkdirSync(sub, { recursive: true });

    const first = addRepository(env.context.db, { path: outer, allowNonGit: false });
    const second = addRepository(env.context.db, { path: sub, allowNonGit: false });
    expect(second.alreadyRegistered).toBe(true);
    expect(second.repository.slug).toBe(first.repository.slug);
  });

  it('finds the registered repository containing a path, preferring the longest match', () => {
    const outer = createGitRepo('outer', { 'a.txt': 'a\n' }, { parent: repoParent });
    addRepository(env.context.db, { path: outer, allowNonGit: false });

    // A genuinely nested git repository (submodule-style) is its own repository, and paths inside
    // it must attribute to it rather than to its parent.
    const nested = createGitRepo('inner', { 'b.txt': 'b\n' }, { parent: join(outer, 'packages') });
    addRepository(env.context.db, { path: nested, allowNonGit: false });

    expect(findRepositoryForPath(env.context.db, join(outer, 'a.txt'))?.slug).toBe('outer');
    expect(findRepositoryForPath(env.context.db, join(nested, 'deep', 'file.ts'))?.slug).toBe(
      'inner',
    );
    expect(findRepositoryForPath(env.context.db, tempDir('wctx-elsewhere-'))).toBeUndefined();
  });

  it('resolves a repository by slug, id, or path', () => {
    const added = addRepo('upload-sdk-demo');
    expect(requireRepository(env.context.db, 'upload-sdk-demo').id).toBe(added.repository.id);
    expect(requireRepository(env.context.db, added.repository.id).slug).toBe('upload-sdk-demo');
    expect(requireRepository(env.context.db, added.repository.path).slug).toBe('upload-sdk-demo');
    expect(() => requireRepository(env.context.db, 'no-such-repo')).toThrow(/not found/);
  });

  describe('relations', () => {
    beforeEach(() => {
      createWorkspace(env.context.db, { slug: 'docs-platform' });
      addRepo('docs-ui-demo', 'docs-platform');
      addRepo('upload-sdk-demo', 'docs-platform');
      addRepo('storage-api-demo', 'docs-platform');
    });

    it('adds a directional relation and rejects duplicates and self-relations', () => {
      const relation = addRelation(env.context.db, {
        source: 'docs-ui-demo',
        target: 'upload-sdk-demo',
        type: 'uses',
        evidence: 'imports @acme/uploadSdk',
      });
      expect(relation).toMatchObject({
        sourceSlug: 'docs-ui-demo',
        targetSlug: 'upload-sdk-demo',
        type: 'uses',
      });

      expect(() =>
        addRelation(env.context.db, {
          source: 'docs-ui-demo',
          target: 'upload-sdk-demo',
          type: 'uses',
        }),
      ).toThrow(/already exists/);

      // The reverse edge is a different relation and is allowed.
      expect(() =>
        addRelation(env.context.db, {
          source: 'upload-sdk-demo',
          target: 'docs-ui-demo',
          type: 'related',
        }),
      ).not.toThrow();

      expect(() =>
        addRelation(env.context.db, {
          source: 'upload-sdk-demo',
          target: 'upload-sdk-demo',
          type: 'uses',
        }),
      ).toThrow(/cannot relate to itself/);
    });

    it('lists relations scoped to a workspace or a repository', () => {
      addRelation(env.context.db, {
        source: 'docs-ui-demo',
        target: 'upload-sdk-demo',
        type: 'uses',
      });
      addRelation(env.context.db, {
        source: 'upload-sdk-demo',
        target: 'storage-api-demo',
        type: 'calls',
      });

      expect(listRelations(env.context.db)).toHaveLength(2);
      expect(listRelations(env.context.db, { workspaceRef: 'docs-platform' })).toHaveLength(2);
      expect(
        listRelations(env.context.db, { repositoryRef: 'storage-api-demo' }).map((r) => r.type),
      ).toEqual(['calls']);

      // A relation with an endpoint outside the workspace is not part of that workspace topology.
      addRepo('unrelated-demo');
      addRelation(env.context.db, {
        source: 'upload-sdk-demo',
        target: 'unrelated-demo',
        type: 'related',
      });
      expect(listRelations(env.context.db, { workspaceRef: 'docs-platform' })).toHaveLength(2);
      expect(listRelations(env.context.db)).toHaveLength(3);
    });

    it('traverses relations in both directions with depth and direction', () => {
      addRelation(env.context.db, {
        source: 'docs-ui-demo',
        target: 'upload-sdk-demo',
        type: 'uses',
      });
      addRelation(env.context.db, {
        source: 'upload-sdk-demo',
        target: 'storage-api-demo',
        type: 'calls',
      });

      // From the SDK: the UI is a direct consumer (incoming), the API a direct dependency.
      const fromSdk = relatedRepositories(
        env.context.db,
        requireRepository(env.context.db, 'upload-sdk-demo').id,
        2,
      );
      const bySlug = new Map(fromSdk.map((item) => [item.repository.slug, item]));
      expect(bySlug.get('docs-ui-demo')).toMatchObject({
        depth: 1,
        direction: 'incoming',
        viaTypes: ['uses'],
      });
      expect(bySlug.get('storage-api-demo')).toMatchObject({
        depth: 1,
        direction: 'outgoing',
        viaTypes: ['calls'],
      });

      // From the UI: the API is two hops away.
      const fromUi = relatedRepositories(
        env.context.db,
        requireRepository(env.context.db, 'docs-ui-demo').id,
        2,
      );
      expect(fromUi.find((item) => item.repository.slug === 'storage-api-demo')).toMatchObject({
        depth: 2,
      });

      // Depth 1 excludes it.
      const shallow = relatedRepositories(
        env.context.db,
        requireRepository(env.context.db, 'docs-ui-demo').id,
        1,
      );
      expect(shallow.map((item) => item.repository.slug)).toEqual(['upload-sdk-demo']);
    });

    it('records mixed direction and multiple relation types on the same pair', () => {
      addRelation(env.context.db, {
        source: 'docs-ui-demo',
        target: 'upload-sdk-demo',
        type: 'uses',
      });
      addRelation(env.context.db, {
        source: 'docs-ui-demo',
        target: 'upload-sdk-demo',
        type: 'imports',
      });
      addRelation(env.context.db, {
        source: 'upload-sdk-demo',
        target: 'docs-ui-demo',
        type: 'related',
      });

      const [related] = relatedRepositories(
        env.context.db,
        requireRepository(env.context.db, 'docs-ui-demo').id,
        1,
      );
      expect(related?.direction).toBe('mixed');
      expect(related?.viaTypes.toSorted()).toEqual(['imports', 'related', 'uses']);
    });

    it('does not loop forever on a relation cycle', () => {
      addRelation(env.context.db, {
        source: 'docs-ui-demo',
        target: 'upload-sdk-demo',
        type: 'uses',
      });
      addRelation(env.context.db, {
        source: 'upload-sdk-demo',
        target: 'storage-api-demo',
        type: 'calls',
      });
      addRelation(env.context.db, {
        source: 'storage-api-demo',
        target: 'docs-ui-demo',
        type: 'related',
      });

      const related = relatedRepositories(
        env.context.db,
        requireRepository(env.context.db, 'docs-ui-demo').id,
        5,
      );
      expect(related.map((item) => item.repository.slug).toSorted()).toEqual([
        'storage-api-demo',
        'upload-sdk-demo',
      ]);
    });

    it('removes relations', () => {
      addRelation(env.context.db, {
        source: 'docs-ui-demo',
        target: 'upload-sdk-demo',
        type: 'uses',
      });
      expect(removeRelation(env.context.db, 'docs-ui-demo', 'upload-sdk-demo', 'uses')).toBe(true);
      expect(removeRelation(env.context.db, 'docs-ui-demo', 'upload-sdk-demo', 'uses')).toBe(false);
      expect(listRelations(env.context.db)).toHaveLength(0);
    });

    it('reports repositories sharing a workspace', () => {
      const sdkId = requireRepository(env.context.db, 'upload-sdk-demo').id;
      const shared = repositoriesSharingWorkspace(env.context.db, sdkId);
      expect([...shared].length).toBe(2);
      expect(shared.has(requireRepository(env.context.db, 'docs-ui-demo').id)).toBe(true);
      expect(shared.has(sdkId)).toBe(false);
    });

    it('cascades relation deletion when a repository is removed', () => {
      addRelation(env.context.db, {
        source: 'docs-ui-demo',
        target: 'upload-sdk-demo',
        type: 'uses',
      });
      env.context.db.prepare(`DELETE FROM repositories WHERE slug = 'upload-sdk-demo'`).run();
      expect(listRelations(env.context.db)).toHaveLength(0);
    });
  });

  it('purges a workspace without deleting repositories', () => {
    createWorkspace(env.context.db, { slug: 'docs-platform' });
    addRepo('docs-ui-demo', 'docs-platform');
    const workspace = requireWorkspace(env.context.db, 'docs-platform');
    expect(workspaceStats(env.context.db, workspace.id).repositories).toBe(1);

    const result = purgeWorkspace(env.context.db, 'docs-platform');
    expect(result.removedMemberships).toBe(1);
    expect(listRepositories(env.context.db)).toHaveLength(1);
    expect(() => requireWorkspace(env.context.db, 'docs-platform')).toThrow(/not found/);
  });

  it('indexes catalog entities for full-text search', () => {
    createWorkspace(env.context.db, {
      slug: 'docs-platform',
      description: 'document management',
    });
    addRepo('upload-sdk-demo', 'docs-platform');

    const search = (text: string): string[] =>
      env.context.db
        .prepare<[string], { slug: string }>(
          `SELECT slug FROM catalog_fts WHERE catalog_fts MATCH ? ORDER BY rank`,
        )
        .all(toMatchQuery(text) ?? '')
        .map((hit) => hit.slug);

    expect(search('management')).toContain('docs-platform');
    // A hyphenated slug is FTS5 syntax if passed raw; it must go through the query builder.
    expect(search('upload-sdk-demo')).toContain('upload-sdk-demo');
  });
});
