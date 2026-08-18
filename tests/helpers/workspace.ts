import { addRelation } from '../../src/catalog/relations.js';
import { addRepository } from '../../src/catalog/repositories.js';
import { createWorkspace } from '../../src/catalog/workspaces.js';
import { loadConfig, paths } from '../../src/config/index.js';
import { FixtureExtractor } from '../../src/evidence/extract.js';
import { finalizeSession } from '../../src/evidence/store.js';
import { GenericJsonlAdapter } from '../../src/importers/generic-jsonl.js';
import { importSession, type StoredSession } from '../../src/sessions/store.js';
import { fixturePath, renderFixture } from './fixtures.js';
import { createGitRepo, createTestEnv, tempDir, type TestEnv } from './temp.js';

/**
 * Builds the three-repository demo workspace used by the integration tests.
 *
 * Kept in one place so every test exercises the same topology the demo and the evaluation use: a
 * session that ran in docs-ui-demo, recording evidence about upload-sdk-demo and storage-api-demo.
 */
export interface DemoWorkspace {
  env: TestEnv;
  verifyUi: string;
  uploadSdk: string;
  storageApi: string;
  session: StoredSession;
  config: () => ReturnType<typeof loadConfig>;
  cleanup: () => void;
}

export async function buildDemoWorkspace(): Promise<DemoWorkspace> {
  const env = createTestEnv();
  const repoParent = tempDir('wctx-repos-');

  const verifyUi = createGitRepo(
    'docs-ui-demo',
    {
      'src/hooks/useUpload.ts':
        'export function useUpload() {\n  return sdk.uploadDocument(blob);\n}\n',
      'package.json': '{ "name": "docs-ui-demo" }\n',
    },
    { parent: repoParent },
  );
  const uploadSdk = createGitRepo(
    'upload-sdk-demo',
    {
      // Deliberately shaped so that line 14 — the line the evidence fixture records — falls inside
      // uploadDocument. A fixture pointing at a line the file does not have would make the
      // line-range freshness check silently report "changed elsewhere" for real edits.
      'src/upload/uploadDocument.ts': [
        `import { post } from '../transport';`,
        ``,
        `export interface UploadResult {`,
        `  ok: boolean;`,
        `  reason?: 'session-expired' | 'rejected' | 'network';`,
        `}`,
        ``,
        `/**`,
        ` * Uploads a uploaded file to the storage service.`,
        ` */`,
        `export async function uploadDocument(blob: Blob): Promise<UploadResult> {`,
        `  const response = await post('/session/image', blob);`,
        ``,
        `  if (response.status === 419) {`,
        `    return { ok: false, reason: 'session-expired' };`,
        `  }`,
        `  if (response.status >= 400) {`,
        `    return { ok: false, reason: 'rejected' };`,
        `  }`,
        `  return { ok: true };`,
        `}`,
        ``,
      ].join('\n'),
      'src/index.ts': 'export * from "./session/uploadDocument.js";\n',
    },
    { parent: repoParent },
  );
  const storageApi = createGitRepo(
    'storage-api-demo',
    { 'src/routes/session.ts': 'export const createSession = () => {};\n' },
    { parent: repoParent },
  );

  createWorkspace(env.context.db, {
    slug: 'docs-platform',
    name: 'Docs Platform',
    description: 'Document management product spanning a UI, an SDK, and a storage service',
  });

  for (const [path, type, role] of [
    [verifyUi, 'frontend', 'ui'],
    [uploadSdk, 'sdk', 'sdk'],
    [storageApi, 'service', 'backend'],
  ] as const) {
    addRepository(env.context.db, {
      path,
      workspace: 'docs-platform',
      type,
      role,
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
    evidence: 'POST /session/image',
  });

  const config = () => loadConfig(paths(env.dataDir));

  const transcript = renderFixture('session-a.jsonl', {
    __DOCS_UI_PATH__: verifyUi,
    __UPLOAD_SDK_PATH__: uploadSdk,
  });
  const imported = importSession(env.context.db, new GenericJsonlAdapter().load(transcript), {
    paths: paths(env.dataDir),
    config: config(),
  });

  const bundle = await new FixtureExtractor(fixturePath('evidence-session-a.json')).extract();
  finalizeSession(
    env.context.db,
    {
      sessionId: imported.session.id,
      summary: bundle.summary ?? 'Investigated document upload failures.',
      findings: bundle.items.filter((item) => item.kind === 'finding'),
      decisions: bundle.items.filter((item) => item.kind === 'decision'),
      unresolvedQuestions: bundle.items.filter((item) => item.kind === 'unresolved_question'),
    },
    { extractor: bundle.extractor },
  );

  return {
    env,
    verifyUi,
    uploadSdk,
    storageApi,
    session: imported.session,
    config,
    cleanup: () => {
      env.cleanup();
    },
  };
}
