import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createWorkspace } from '../../src/catalog/workspaces.js';
import { addRepository } from '../../src/catalog/repositories.js';
import { GenericJsonlAdapter } from '../../src/importers/generic-jsonl.js';
import {
  deleteSession,
  importSession,
  listSessionEvents,
  listSessionRepositories,
  listSessions,
  readTranscript,
  requireSession,
  sessionActivity,
  updateSession,
} from '../../src/sessions/store.js';
import { loadConfig, paths } from '../../src/config/index.js';
import { renderFixture } from '../helpers/fixtures.js';
import { createGitRepo, createTestEnv, tempDir, type TestEnv } from '../helpers/temp.js';

/**
 * Integration coverage for the import pipeline: transcript → normalized session → database, with
 * the cross-repository attribution that the whole product depends on.
 */
describe('session import', () => {
  let env: TestEnv;
  let repoParent: string;
  let verifyUi: string;
  let uploadSdk: string;
  let fixture: string;

  const importOptions = () => ({
    paths: paths(env.dataDir),
    config: loadConfig(paths(env.dataDir)),
  });

  beforeEach(() => {
    env = createTestEnv();
    repoParent = tempDir('wctx-repos-');
    verifyUi = createGitRepo(
      'docs-ui-demo',
      { 'src/hooks/useUpload.ts': 'export const useUpload = () => {};\n' },
      { parent: repoParent },
    );
    uploadSdk = createGitRepo(
      'upload-sdk-demo',
      { 'src/upload/uploadDocument.ts': 'export async function uploadDocument() {}\n' },
      { parent: repoParent },
    );

    createWorkspace(env.context.db, { slug: 'docs-platform' });
    addRepository(env.context.db, {
      path: verifyUi,
      workspace: 'docs-platform',
      type: 'frontend',
      allowNonGit: false,
    });
    addRepository(env.context.db, {
      path: uploadSdk,
      workspace: 'docs-platform',
      type: 'sdk',
      allowNonGit: false,
    });

    fixture = renderFixture('session-a.jsonl', {
      __DOCS_UI_PATH__: verifyUi,
      __UPLOAD_SDK_PATH__: uploadSdk,
    });
  });

  afterEach(() => {
    env.cleanup();
  });

  const load = () => new GenericJsonlAdapter().load(fixture);

  it('imports a session with git provenance and workspace attribution', () => {
    const result = importSession(env.context.db, load(), importOptions());
    const { session } = result;

    expect(session.id.startsWith('ses_')).toBe(true);
    expect(session.source).toBe('generic-jsonl');
    expect(session.externalId).toBe('demo-session-a');
    expect(session.primaryRepositorySlug).toBe('docs-ui-demo');
    // The repository belongs to exactly one workspace, so attribution is unambiguous.
    expect(session.workspaceSlug).toBe('docs-platform');
    expect(session.branch).toBe('main');
    // The transcript did not record a commit, so the repository's current HEAD is used.
    expect(session.startCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(session.messageCount).toBeGreaterThan(10);
    expect(result.unattributed).toBeUndefined();
  });

  it('links every repository the session touched, with roles', () => {
    const result = importSession(env.context.db, load(), importOptions());
    const repositories = listSessionRepositories(env.context.db, result.session.id);

    // This is the core claim: a session that ran in docs-ui is linked to uploadSdk because it read
    // a file there. That link is what makes the evidence findable from uploadSdk later.
    expect(repositories.map(({ slug, role }) => ({ slug, role }))).toEqual([
      { slug: 'docs-ui-demo', role: 'primary' },
      { slug: 'upload-sdk-demo', role: 'referenced' },
    ]);

    // Each link records that repository's own HEAD, which is what lets evidence about uploadSdk be
    // anchored to a uploadSdk commit rather than to docs-ui's.
    const commits = repositories.map((entry) => entry.commit);
    expect(commits.every((commit) => /^[0-9a-f]{40}$/.test(commit ?? ''))).toBe(true);
    expect(new Set(commits).size).toBe(2);
  });

  it('stores event file paths relative to their own repository', () => {
    const result = importSession(env.context.db, load(), importOptions());
    const events = listSessionEvents(env.context.db, result.session.id);

    const uiRead = events.find(
      (event) => event.repositorySlug === 'docs-ui-demo' && event.type === 'file_read',
    );
    expect(uiRead?.filePath).toBe('src/hooks/useUpload.ts');

    const sdkRead = events.find(
      (event) => event.repositorySlug === 'upload-sdk-demo' && event.type === 'file_read',
    );
    expect(sdkRead?.filePath).toBe('src/upload/uploadDocument.ts');

    // The failed test run is preserved as an error event.
    expect(events.some((event) => event.type === 'error')).toBe(true);
  });

  it('summarizes deterministic activity from stored events', () => {
    const result = importSession(env.context.db, load(), importOptions());
    const activity = sessionActivity(env.context.db, result.session.id);

    expect(activity.filesRead).toContain('src/hooks/useUpload.ts');
    expect(activity.filesRead).toContain('src/upload/uploadDocument.ts');
    expect(activity.commands).toContain('pnpm test --filter upload');
    expect(activity.searches).toContain('uploadDocument');
    expect(activity.errors).toBe(1);
  });

  it('copies the transcript into local storage and writes a redacted copy', () => {
    const result = importSession(env.context.db, load(), importOptions());
    const { session } = result;

    expect(session.rawTranscriptPath).toBeDefined();
    expect(existsSync(session.rawTranscriptPath ?? '')).toBe(true);
    expect(session.rawTranscriptPath?.startsWith(paths(env.dataDir).transcripts)).toBe(true);

    expect(session.redactedTranscriptPath).toBeDefined();
    expect(existsSync(session.redactedTranscriptPath ?? '')).toBe(true);

    // The copy is independent of the source file: deleting the original must not lose provenance.
    const stored = readFileSync(session.rawTranscriptPath ?? '', 'utf8');
    expect(stored).toContain('uploadDocument');

    // readTranscript prefers the redacted copy.
    expect(readTranscript(session)).toContain('uploadDocument');
  });

  it('redacts secret-like content in the stored transcript but keeps the raw copy intact', () => {
    const hostileFixture = renderFixture('session-hostile.jsonl', { __REPO_PATH__: uploadSdk });
    const hostile = new GenericJsonlAdapter().load(hostileFixture);
    const result = importSession(env.context.db, hostile, importOptions());

    const redacted = readTranscript(result.session) ?? '';
    expect(redacted).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(redacted).not.toContain('ghp_EXAMPLENOTAREALTOKENabcdefghij');
    expect(redacted).not.toContain('hunter2');
    expect(redacted).toMatch(/\[REDACTED:/);
    expect(Object.keys(result.redactionCounts).length).toBeGreaterThan(0);

    // The raw copy is deliberately unmodified — redaction is a serving concern, not a storage one.
    const raw = readTranscript(result.session, { raw: true }) ?? '';
    expect(raw).toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('can skip transcript storage entirely', () => {
    const result = importSession(env.context.db, load(), {
      ...importOptions(),
      storeTranscript: false,
    });
    expect(result.session.rawTranscriptPath).toBeUndefined();
    expect(readTranscript(result.session)).toBeUndefined();
  });

  it('prevents duplicate imports by content hash and by external id', () => {
    importSession(env.context.db, load(), importOptions());

    expect(() => importSession(env.context.db, load(), importOptions())).toThrow(
      /already been imported/,
    );

    // A different transcript that reuses the same external id is also rejected.
    const sameId = { ...load(), messages: load().messages.slice(0, 3) };
    expect(() => importSession(env.context.db, sameId, importOptions())).toThrow(
      /already imported/,
    );

    // --force overrides both.
    const forced = importSession(env.context.db, load(), { ...importOptions(), force: true });
    expect(forced.session.id).toBeDefined();
    expect(listSessions(env.context.db)).toHaveLength(2);
  });

  it('reports an unattributed session rather than guessing', () => {
    const orphan = renderFixture('session-a.jsonl', {
      __DOCS_UI_PATH__: '/somewhere/not/registered',
      __UPLOAD_SDK_PATH__: '/somewhere/else',
    });
    const result = importSession(
      env.context.db,
      new GenericJsonlAdapter().load(orphan),
      importOptions(),
    );

    expect(result.session.primaryRepositorySlug).toBeUndefined();
    expect(result.unattributed).toMatch(/No registered repository/);
    // The session is still imported: its content is useful even without attribution.
    expect(requireSession(env.context.db, result.session.id).title).toBeDefined();
  });

  it('honours an explicit repository override', () => {
    const result = importSession(env.context.db, load(), {
      ...importOptions(),
      repository: 'upload-sdk-demo',
    });
    expect(result.session.primaryRepositorySlug).toBe('upload-sdk-demo');
  });

  it('rejects an unknown repository override', () => {
    expect(() =>
      importSession(env.context.db, load(), { ...importOptions(), repository: 'no-such-repo' }),
    ).toThrow(/not found/);
  });

  it('leaves the workspace unset when a repository belongs to several workspaces', () => {
    createWorkspace(env.context.db, { slug: 'other-platform' });
    addRepository(env.context.db, {
      path: verifyUi,
      workspace: 'other-platform',
      allowNonGit: false,
    });

    const result = importSession(env.context.db, load(), importOptions());
    expect(result.session.primaryRepositorySlug).toBe('docs-ui-demo');
    // Ambiguous membership is left unresolved rather than guessed at.
    expect(result.session.workspaceSlug).toBeUndefined();

    // An explicit workspace resolves it.
    const explicit = importSession(env.context.db, load(), {
      ...importOptions(),
      workspace: 'other-platform',
      force: true,
    });
    expect(explicit.session.workspaceSlug).toBe('other-platform');
  });

  it('indexes the session for full-text search and keeps the index in step with updates', () => {
    const result = importSession(env.context.db, load(), importOptions());
    const indexed = env.context.db
      .prepare<[string], { title: string; summary: string }>(
        `SELECT title, summary FROM sessions_fts WHERE session_id = ?`,
      )
      .get(result.session.id);
    expect(indexed?.title).toContain('Document upload');

    updateSession(env.context.db, result.session.id, {
      summary: 'Upload SDK does not retry expired sessions',
      status: 'processed',
    });
    const reindexed = env.context.db
      .prepare<[string], { summary: string }>(
        `SELECT summary FROM sessions_fts WHERE session_id = ?`,
      )
      .get(result.session.id);
    expect(reindexed?.summary).toContain('does not retry');
    expect(requireSession(env.context.db, result.session.id).status).toBe('processed');
  });

  it('deletes a session, its events, and its transcripts', () => {
    const result = importSession(env.context.db, load(), importOptions());
    const { rawTranscriptPath, redactedTranscriptPath } = result.session;

    const deleted = deleteSession(env.context.db, result.session.id);
    expect(deleted.removedTranscripts).toHaveLength(2);
    expect(existsSync(rawTranscriptPath ?? '')).toBe(false);
    expect(existsSync(redactedTranscriptPath ?? '')).toBe(false);
    expect(listSessions(env.context.db)).toHaveLength(0);
    expect(listSessionEvents(env.context.db, result.session.id)).toHaveLength(0);
    expect(
      env.context.db
        .prepare<[string], { n: number }>(
          `SELECT COUNT(*) AS n FROM sessions_fts WHERE session_id = ?`,
        )
        .get(result.session.id)?.n,
    ).toBe(0);
  });

  it('can keep transcripts when deleting a session', () => {
    const result = importSession(env.context.db, load(), importOptions());
    const { rawTranscriptPath } = result.session;
    deleteSession(env.context.db, result.session.id, { keepTranscript: true });
    expect(existsSync(rawTranscriptPath ?? '')).toBe(true);
  });

  it('lists sessions filtered by repository, including referenced repositories', () => {
    importSession(env.context.db, load(), importOptions());

    const uploadSdkRepoId = env.context.db
      .prepare<[], { id: string }>(`SELECT id FROM repositories WHERE slug = 'upload-sdk-demo'`)
      .get()?.id;
    expect(uploadSdkRepoId).toBeDefined();

    // The session ran in docs-ui, but it must be listable from uploadSdk — it touched files there.
    const fromUploadSdk = listSessions(env.context.db, { repositoryId: uploadSdkRepoId ?? '' });
    expect(fromUploadSdk).toHaveLength(1);
    expect(fromUploadSdk[0]?.primaryRepositorySlug).toBe('docs-ui-demo');
  });
});
