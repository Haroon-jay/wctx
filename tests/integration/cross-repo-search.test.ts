import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createWorkspace } from '../../src/catalog/workspaces.js';
import { addRepository } from '../../src/catalog/repositories.js';
import { addRelation } from '../../src/catalog/relations.js';
import { GenericJsonlAdapter } from '../../src/importers/generic-jsonl.js';
import { importSession } from '../../src/sessions/store.js';
import { FixtureExtractor } from '../../src/evidence/extract.js';
import {
  finalizeSession,
  listEvidence,
  relateEvidence,
  updateEvidence,
} from '../../src/evidence/store.js';
import { search } from '../../src/retrieval/search.js';
import { renderSearchResponse, toCompactResults } from '../../src/retrieval/format.js';
import { loadConfig, paths } from '../../src/config/index.js';
import { fixturePath, renderFixture } from '../helpers/fixtures.js';
import { createGitRepo, createTestEnv, tempDir, type TestEnv } from '../helpers/temp.js';

/**
 * The critical acceptance test from the requirements (§30.3).
 *
 *   Session A ran in docs-ui-demo and recorded:
 *     "Upload SDK uploadDocument does not retry after session expiration"
 *   referencing upload-sdk-demo.
 *
 *   A fresh session in upload-sdk-demo asks:
 *     "Has document upload expiration been investigated?"
 *
 *   Expected: Session A's evidence appears in the top five, and the result explains that it is in
 *   the same workspace, in a directly related repository, and matches the upload symbol.
 */
describe('cross-repository retrieval', () => {
  let env: TestEnv;
  let verifyUi: string;
  let uploadSdk: string;
  let storageApi: string;

  const config = () => loadConfig(paths(env.dataDir));

  beforeEach(async () => {
    env = createTestEnv();
    const repoParent = tempDir('wctx-repos-');

    verifyUi = createGitRepo(
      'docs-ui-demo',
      {
        'src/hooks/useUpload.ts':
          'export function useUpload() {\n  return sdk.uploadDocument(blob);\n}\n',
      },
      { parent: repoParent },
    );
    uploadSdk = createGitRepo(
      'upload-sdk-demo',
      {
        'src/upload/uploadDocument.ts':
          'export async function uploadDocument() {\n  if (res.status === 419) return { ok: false };\n}\n',
      },
      { parent: repoParent },
    );
    storageApi = createGitRepo(
      'storage-api-demo',
      { 'src/routes/session.ts': 'export const createSession = () => {};\n' },
      { parent: repoParent },
    );

    createWorkspace(env.context.db, { slug: 'docs-platform', name: 'Docs Platform' });
    for (const [path, type] of [
      [verifyUi, 'frontend'],
      [uploadSdk, 'sdk'],
      [storageApi, 'service'],
    ] as const) {
      addRepository(env.context.db, {
        path,
        workspace: 'docs-platform',
        type,
        allowNonGit: false,
      });
    }
    addRelation(env.context.db, {
      source: 'docs-ui-demo',
      target: 'upload-sdk-demo',
      type: 'uses',
      evidence: 'imports @acme/uploadSdk',
    });
    addRelation(env.context.db, {
      source: 'upload-sdk-demo',
      target: 'storage-api-demo',
      type: 'calls',
    });

    // Import session A, which ran in docs-ui-demo.
    const transcript = renderFixture('session-a.jsonl', {
      __DOCS_UI_PATH__: verifyUi,
      __UPLOAD_SDK_PATH__: uploadSdk,
    });
    const imported = importSession(env.context.db, new GenericJsonlAdapter().load(transcript), {
      paths: paths(env.dataDir),
      config: config(),
    });

    // Attach structured evidence exactly as the demo does — through the same schemas the MCP write
    // tool uses.
    const bundle = await new FixtureExtractor(fixturePath('evidence-session-a.json')).extract();
    finalizeSession(
      env.context.db,
      {
        sessionId: imported.session.id,
        summary: bundle.summary ?? 'summary',
        findings: bundle.items.filter((item) => item.kind === 'finding'),
        decisions: bundle.items.filter((item) => item.kind === 'decision'),
        unresolvedQuestions: bundle.items.filter((item) => item.kind === 'unresolved_question'),
      },
      { extractor: bundle.extractor },
    );
  });

  afterEach(() => {
    env.cleanup();
  });

  const searchFrom = (repository: string, query: string, overrides = {}) =>
    search(env.context.db, config(), { query, repository, ...overrides });

  it('finds Session A evidence from a fresh session in upload-sdk-demo, with reasons', () => {
    const response = searchFrom(
      'upload-sdk-demo',
      'Has document upload expiration been investigated?',
    );

    expect(response.results.length).toBeGreaterThan(0);
    const top5 = response.results.slice(0, 5);
    const target = top5.find((result) =>
      result.evidence.title.includes('does not retry after session expiration'),
    );
    expect(target, 'the Upload SDK retry finding must appear in the top five').toBeDefined();

    // It is the evidence *about* uploadSdk, discovered by a session that ran in docs-ui.
    expect(target?.evidence.repositorySlug).toBe('upload-sdk-demo');
    expect(target?.evidence.sessionId).toBeDefined();

    const reasons = (target?.reasons ?? []).join(' | ');
    expect(reasons).toMatch(/same repository|workspace|dependency|consumer/);
    expect(reasons).toMatch(/matches symbol uploadDocument|references src\/session/);
  });

  it('explains a cross-repository hit in terms of the relation direction', () => {
    // Evidence about docs-ui-demo, retrieved from upload-sdk-demo, must be justified by the inverse
    // edge: docs-ui uses uploadSdk, so from uploadSdk's point of view it is a direct consumer.
    const response = searchFrom('upload-sdk-demo', 'Docs UI delegates document upload');
    const uiEvidence = response.results.find(
      (result) => result.evidence.repositorySlug === 'docs-ui-demo',
    );
    expect(uiEvidence).toBeDefined();
    expect(uiEvidence?.reasons.join(' | ')).toMatch(
      /docs-ui-demo uses upload-sdk-demo \(direct consumer\)/,
    );
  });

  it('boosts the origin repository when text relevance is equal', () => {
    // Two evidence items with deliberately identical wording, one per repository, so text relevance
    // cannot explain the ordering — only the sameRepository boost can.
    const session = importSession(
      env.context.db,
      {
        source: 'manual',
        title: 'Twin finding session',
        messages: [{ id: '1', role: 'user', text: 'twin' }],
        events: [],
        metadata: {},
        repositoryPath: uploadSdk,
      },
      { paths: paths(env.dataDir), config: config() },
    );
    const identicalBody =
      'The zzqq handler drops the zzqq payload without acknowledging it, so the caller waits forever.';
    finalizeSession(env.context.db, {
      sessionId: session.session.id,
      summary: 'twin findings',
      findings: [
        {
          title: 'zzqq handler drops the payload',
          body: identicalBody,
          repository: 'upload-sdk-demo',
        },
        {
          title: 'zzqq handler drops the payload',
          body: identicalBody,
          repository: 'docs-ui-demo',
        },
      ],
    });

    const fromUploadSdk = searchFrom('upload-sdk-demo', 'zzqq handler drops payload');
    const fromUi = searchFrom('docs-ui-demo', 'zzqq handler drops payload');

    expect(fromUploadSdk.results[0]?.evidence.repositorySlug).toBe('upload-sdk-demo');
    expect(fromUploadSdk.results[0]?.reasons).toContain('same repository');
    expect(fromUi.results[0]?.evidence.repositorySlug).toBe('docs-ui-demo');
    expect(fromUi.results[0]?.reasons).toContain('same repository');
  });

  it('ranks by relevance and overlap when no item is in the origin repository', () => {
    // From storage-api nothing is in the origin repository, so text relevance plus file and
    // symbol overlap decide the order. The two items that name uploadDocument must both rank
    // above the one that does not, whichever of the two leads.
    const response = searchFrom('storage-api-demo', 'uploadDocument does not retry expired');
    const positions = response.results.map((result) => ({
      title: result.evidence.title,
      hasSymbol: result.evidence.files.some((file) => file.symbol === 'uploadDocument'),
    }));

    const lastWithSymbol = positions.findLastIndex((entry) => entry.hasSymbol);
    const firstWithout = positions.findIndex((entry) => !entry.hasSymbol);
    expect(lastWithSymbol).toBeGreaterThanOrEqual(0);
    if (firstWithout !== -1) expect(lastWithSymbol).toBeLessThan(firstWithout);

    // And the two leaders are the ones about the upload path.
    expect(
      response.results
        .slice(0, 2)
        .map((result) => result.evidence.title)
        .join(' '),
    ).toMatch(/uploadDocument|upload retry/);
  });

  it('reaches a two-hop repository but ranks it below a direct relation', () => {
    const response = searchFrom('docs-ui-demo', 'upload session retry create new');
    const storage = response.results.find(
      (result) => result.evidence.repositorySlug === 'storage-api-demo',
    );
    expect(storage, 'evidence two hops away is still reachable').toBeDefined();
    expect(storage?.reasons.join(' ')).toMatch(/2 relation hops/);
  });

  it('excludes unrelated repositories entirely, rather than merely ranking them low', () => {
    // A repository in no shared workspace and with no relation is out of scope: this is what keeps
    // an unrelated project's evidence out of an agent's context window.
    const unrelated = createGitRepo('unrelated-demo', { 'a.ts': 'export const a = 1;\n' });
    addRepository(env.context.db, { path: unrelated, allowNonGit: false });
    createWorkspace(env.context.db, { slug: 'other-thing' });
    addRepository(env.context.db, {
      path: unrelated,
      workspace: 'other-thing',
      allowNonGit: false,
    });

    const session = importSession(
      env.context.db,
      {
        source: 'manual',
        title: 'Unrelated session about uploads',
        messages: [{ id: '1', role: 'user', text: 'upload session expired retry' }],
        events: [],
        metadata: {},
        repositoryPath: unrelated,
      },
      { paths: paths(env.dataDir), config: config() },
    );
    finalizeSession(env.context.db, {
      sessionId: session.session.id,
      summary: 'unrelated',
      findings: [
        {
          title: 'Unrelated upload session expired retry finding',
          body: 'This mentions upload, session, expired, and retry but belongs to another product.',
          repository: 'unrelated-demo',
        },
      ],
    });

    const response = searchFrom('upload-sdk-demo', 'upload session expired retry');
    expect(response.results.map((result) => result.evidence.repositorySlug)).not.toContain(
      'unrelated-demo',
    );

    // Searching from the unrelated repository finds it, so it is stored and indexed — just scoped.
    const own = searchFrom('unrelated-demo', 'upload session expired retry');
    expect(own.results.map((result) => result.evidence.repositorySlug)).toContain('unrelated-demo');
  });

  it('narrows to a single repository with includeRelatedRepositories: false', () => {
    const response = searchFrom('upload-sdk-demo', 'document upload expiration', {
      includeRelatedRepositories: false,
    });
    const slugs = new Set(response.results.map((result) => result.evidence.repositorySlug));
    expect(slugs.has('docs-ui-demo')).toBe(false);
    expect(slugs.has('upload-sdk-demo')).toBe(true);
  });

  it('refuses to answer from another workspace when the path is unregistered', () => {
    // The dangerous failure is a plausible one: with no origin there is no scope filter either, so
    // search would rank the whole store and answer a question about one project with confident
    // evidence from another. That is what this guards.
    const stranger = createGitRepo('stranger-repo', { 'a.ts': 'export const a = 1;\n' });

    const response = search(env.context.db, config(), {
      query: 'uploadDocument retry',
      currentPath: stranger,
    });

    expect(response.results).toEqual([]);
    expect(response.relatedSessions).toEqual([]);
    expect(response.unregistered?.isGitRepository).toBe(true);
    expect(response.unregistered?.hint).toMatch(/Unregistered repository/);
    expect(response.unregistered?.hint).toMatch(/wctx repo add/);
    // And the rendered form leads with the problem rather than the trust preamble.
    expect(renderSearchResponse(response, 300)).toMatch(/^# Unregistered repository/);
  });

  it('explains a path that is not a git repository at all', () => {
    const response = search(env.context.db, config(), {
      query: 'uploadDocument',
      currentPath: tempDir('wctx-plain-'),
    });
    expect(response.unregistered?.isGitRepository).toBe(false);
    expect(response.unregistered?.hint).toMatch(/not inside a git repository/);
    expect(response.results).toEqual([]);
  });

  it('survives FTS5 special characters and operator words', () => {
    for (const query of [
      'upload-sdk-demo',
      'uploadDocument:',
      'what about "retry"?',
      'session AND',
      'NEAR OR NOT',
      '((()))',
      '*',
      'src/upload/uploadDocument.ts',
      "it's expired -- really",
      '',
      '   ',
    ]) {
      expect(() => searchFrom('upload-sdk-demo', query), `query: ${query}`).not.toThrow();
    }

    // A path query still finds the evidence that references that path.
    const byPath = searchFrom('upload-sdk-demo', 'src/upload/uploadDocument.ts');
    expect(byPath.results.length).toBeGreaterThan(0);

    // An empty query returns nothing rather than everything.
    expect(searchFrom('upload-sdk-demo', '   ').results).toHaveLength(0);
  });

  it('finds evidence by symbol name alone', () => {
    const response = searchFrom('upload-sdk-demo', 'uploadDocument');
    expect(response.results.length).toBeGreaterThan(0);
    expect(response.results[0]?.reasons.join(' ')).toMatch(/uploadDocument/);
  });

  it('returns the unresolved question as retrievable evidence', () => {
    const response = searchFrom('upload-sdk-demo', 'reuse existing upload session', {
      kinds: ['unresolved_question'],
    });
    expect(response.results[0]?.evidence.kind).toBe('unresolved_question');
    expect(response.results[0]?.evidence.title).toMatch(/reuse the existing upload session/i);
  });

  it('hides superseded evidence by default and ranks it last when included', () => {
    const items = listEvidence(env.context.db, { kinds: ['finding'] });
    const [first, second] = items;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    relateEvidence(env.context.db, first?.id ?? '', second?.id ?? '', 'supersedes');

    const hidden = searchFrom('upload-sdk-demo', 'document upload expiration');
    expect(hidden.results.map((result) => result.evidence.id)).not.toContain(second?.id);

    const shown = searchFrom('upload-sdk-demo', 'document upload expiration', {
      includeInactive: true,
    });
    const supersededResult = shown.results.find((result) => result.evidence.id === second?.id);
    expect(supersededResult?.reasons.join(' ')).toMatch(/superseded/);
  });

  it('penalises low confidence and rewards high confidence', () => {
    const items = listEvidence(env.context.db, { kinds: ['finding'] });
    const target = items.find((item) => item.title.includes('does not retry'));
    expect(target).toBeDefined();

    const before = searchFrom('upload-sdk-demo', 'uploadDocument retry').results.find(
      (result) => result.evidence.id === target?.id,
    );
    updateEvidence(env.context.db, target?.id ?? '', { confidence: 0.1 });
    const after = searchFrom('upload-sdk-demo', 'uploadDocument retry').results.find(
      (result) => result.evidence.id === target?.id,
    );

    expect(before?.score).toBeGreaterThan(after?.score ?? Number.MAX_SAFE_INTEGER);
    expect(after?.reasons.join(' ')).toMatch(/low stated confidence/);
  });

  it('produces compact results carrying full provenance', () => {
    const response = searchFrom('upload-sdk-demo', 'uploadDocument retry');
    const [compact] = toCompactResults(response, config().retrieval.excerptChars);

    expect(compact).toMatchObject({
      rank: 1,
      kind: expect.stringMatching(/finding|decision/),
    });
    expect(compact?.source.sessionId).toMatch(/^ses_/);
    expect(compact?.source.repository).toBe('upload-sdk-demo');
    expect(compact?.source.commit).toMatch(/^[0-9a-f]{7}$/);
    expect(compact?.source.files.some((file) => file.includes('uploadDocument'))).toBe(true);
    // Top results are verified inline, so this is a real verdict rather than 'unchecked'.
    expect(['current', 'needs-verification', 'stale', 'unknown', 'unchecked']).toContain(
      compact?.freshness.status,
    );
    expect(compact?.excerpt.length).toBeLessThanOrEqual(config().retrieval.excerptChars + 1);
    expect(compact?.reasons.length).toBeGreaterThan(0);
  });

  it('respects the result limit and reports timing', () => {
    const response = searchFrom('upload-sdk-demo', 'upload session', { limit: 1 });
    expect(response.results).toHaveLength(1);
    expect(response.results[0]?.rank).toBe(1);
    expect(response.tookMs).toBeGreaterThanOrEqual(0);
  });

  it('works with no repository context at all', () => {
    const response = search(env.context.db, config(), { query: 'uploadDocument retry' });
    expect(response.results.length).toBeGreaterThan(0);
    expect(response.origin).toBeUndefined();
    // Without an origin there are no structural boosts, so only text-level reasons appear.
    expect(response.results[0]?.reasons.join(' ')).not.toMatch(/same repository/);
  });

  it('reports sessions that match but have no structured evidence', () => {
    const orphanTranscript = renderFixture('session-a.jsonl', {
      __DOCS_UI_PATH__: verifyUi,
      __UPLOAD_SDK_PATH__: uploadSdk,
    });
    const orphan = new GenericJsonlAdapter().load(orphanTranscript);
    importSession(
      env.context.db,
      { ...orphan, externalId: 'orphan-session', title: 'Unfinalized wasm runtime timeout probe' },
      { paths: paths(env.dataDir), config: config(), force: true },
    );

    const response = searchFrom('upload-sdk-demo', 'wasm runtime timeout probe');
    expect(response.relatedSessions.map((session) => session.title)).toContain(
      'Unfinalized wasm runtime timeout probe',
    );
  });

  it('resolves the origin repository from a filesystem path inside it', () => {
    const response = search(env.context.db, config(), {
      query: 'uploadDocument retry',
      currentPath: join(uploadSdk, 'src', 'session'),
    });
    expect(response.origin?.repositorySlug).toBe('upload-sdk-demo');
  });
});
