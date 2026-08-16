import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Synthetic demo repositories.
 *
 * Every name, path, and scenario below is invented.
 * of the problem (a UI that delegates uploads to an SDK that calls a storage service) is a common
 * one, and is used because it makes the cross-repository point obvious in a few seconds.
 *
 * These are created *outside* the product repository — nested git repositories inside it would
 * confuse tooling and could be committed by accident.
 */

export const DEMO_ROOT = process.env.WCTX_DEMO_ROOT ?? '/tmp/workspace-evidence-demo';
export const DEMO_DATA_DIR = join(DEMO_ROOT, '.wctx-data');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Demo Author',
  GIT_AUTHOR_EMAIL: 'demo@example.invalid',
  GIT_COMMITTER_NAME: 'Demo Author',
  GIT_COMMITTER_EMAIL: 'demo@example.invalid',
  // Isolate from the developer's git config so hooks, signing, and templates cannot interfere.
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

export function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export interface DemoRepo {
  slug: string;
  path: string;
  type: 'frontend' | 'sdk' | 'service';
  role: string;
  description: string;
}

interface Commit {
  message: string;
  files: Record<string, string>;
}

interface RepoSpec extends Omit<DemoRepo, 'path'> {
  commits: Commit[];
}

const REPOS: RepoSpec[] = [
  {
    slug: 'docs-ui-demo',
    type: 'frontend',
    role: 'ui',
    description: 'Browser UI for the document upload flow',
    commits: [
      {
        message: 'feat: add upload step',
        files: {
          'package.json': JSON.stringify(
            { name: 'docs-ui-demo', private: true, dependencies: { '@acme/uploadSdk': '1.4.0' } },
            null,
            2,
          ),
          'src/hooks/useUpload.ts': `import { sdk } from '../sdk';

/**
 * Drives the document upload step. The image is handed to the SDK; this hook never
 * talks to the storage service directly.
 */
export function useUpload() {
  async function submit(blob: Blob) {
    const result = await sdk.uploadDocument(blob);
    if (!result.ok) {
      return { status: 'failed' as const, reason: result.reason };
    }
    return { status: 'accepted' as const };
  }

  return { submit };
}
`,
          'src/sdk.ts': `export { sdk } from '@acme/uploadSdk';\n`,
        },
      },
      {
        message: 'fix: show a clearer message when capture fails',
        files: {
          'src/components/UploadError.tsx': `export function UploadError({ reason }: { reason?: string }) {
  return <p role="alert">We could not process that file{reason ? \`: \${reason}\` : ''}.</p>;
}
`,
        },
      },
    ],
  },
  {
    slug: 'upload-sdk-demo',
    type: 'sdk',
    role: 'sdk',
    description: 'Browser SDK wrapping the storage API',
    commits: [
      {
        message: 'feat: initial upload path',
        files: {
          'package.json': JSON.stringify({ name: '@acme/uploadSdk', version: '1.4.0' }, null, 2),
          'src/upload/uploadDocument.ts': `import { post } from '../transport';

export interface UploadResult {
  ok: boolean;
  reason?: 'session-expired' | 'rejected' | 'network';
}

/**
 * Uploads a uploaded file to the storage service.
 */
export async function uploadDocument(blob: Blob): Promise<UploadResult> {
  const response = await post('/session/image', blob);

  if (response.status === 419) {
    // The upload session has expired.
    return { ok: false, reason: 'session-expired' };
  }
  if (response.status >= 400) {
    return { ok: false, reason: 'rejected' };
  }
  return { ok: true };
}
`,
          'src/transport.ts': `export async function post(path: string, body: unknown) {
  return fetch(path, { method: 'POST', body: body as BodyInit });
}
`,
          'src/index.ts': `export * from './session/uploadDocument.js';\n`,
        },
      },
      {
        message: 'chore: document the upload result codes',
        files: {
          'README.md': `# @acme/uploadSdk

Browser SDK for the upload flow.

## Upload results

| reason            | meaning                                  |
|-------------------|------------------------------------------|
| session-expired   | the upload session is no longer valid |
| rejected          | the file was rejected                    |
| network           | the request did not complete              |
`,
        },
      },
    ],
  },
  {
    slug: 'storage-api-demo',
    type: 'service',
    role: 'backend',
    description: 'Service that owns upload sessions and document review',
    commits: [
      {
        message: 'feat: session lifecycle',
        files: {
          'package.json': JSON.stringify({ name: 'storage-api-demo', private: true }, null, 2),
          'src/routes/session.ts': `const SESSION_TTL_SECONDS = 900;

export function createSession() {
  return { id: crypto.randomUUID(), expiresIn: SESSION_TTL_SECONDS };
}

/** Returns 419 once a session has passed its TTL. */
export function assertSessionValid(session: { createdAt: number }) {
  const age = (Date.now() - session.createdAt) / 1000;
  if (age > SESSION_TTL_SECONDS) {
    const error = new Error('session expired');
    (error as Error & { status?: number }).status = 419;
    throw error;
  }
}
`,
          'src/routes/document.ts': `export function postDocument() {
  return { accepted: true };
}
`,
        },
      },
    ],
  },
];

export interface CreateOptions {
  /** Remove and recreate the demo directory. Default true, for determinism. */
  fresh?: boolean;
  root?: string;
}

/** Creates the three demo repositories, each with a small real commit history. */
export function createDemoRepositories(options: CreateOptions = {}): DemoRepo[] {
  const root = options.root ?? DEMO_ROOT;

  if (options.fresh !== false && existsSync(root)) {
    rmSync(root, { recursive: true, force: true });
  }
  mkdirSync(root, { recursive: true });

  const created: DemoRepo[] = [];

  for (const spec of REPOS) {
    const path = join(root, spec.slug);
    mkdirSync(path, { recursive: true });
    git(['init', '--quiet', '--initial-branch=main'], path);

    for (const commit of spec.commits) {
      for (const [relative, content] of Object.entries(commit.files)) {
        const target = join(path, relative);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content, 'utf8');
      }
      git(['add', '-A'], path);
      git(['commit', '--quiet', '-m', commit.message], path);
    }

    created.push({
      slug: spec.slug,
      path,
      type: spec.type,
      role: spec.role,
      description: spec.description,
    });
  }

  return created;
}

/**
 * Simulates the code moving on after a session was captured, which is what the freshness check
 * exists to detect. Returns the new commit.
 */
export function evolveUploadSdk(root = DEMO_ROOT): string {
  const path = join(root, 'upload-sdk-demo');
  writeFileSync(
    join(path, 'src/upload/uploadDocument.ts'),
    `import { post } from '../transport';
import { refreshSession } from './refreshSession';

export interface UploadResult {
  ok: boolean;
  reason?: 'session-expired' | 'rejected' | 'network';
}

/**
 * Uploads a uploaded file to the storage service.
 *
 * Someone has started reworking this path since the investigation: it now refreshes an expired
 * session once before giving up. Whether that matches what the storage service expects is
 * exactly the open question the earlier session recorded.
 */
export async function uploadDocument(blob: Blob, attempt = 0): Promise<UploadResult> {
  const response = await post('/session/image', blob);

  if (response.status === 419 && attempt === 0) {
    await refreshSession();
    return uploadDocument(blob, attempt + 1);
  }
  if (response.status >= 400) {
    return { ok: false, reason: 'rejected' };
  }
  return { ok: true };
}
`,
    'utf8',
  );
  writeFileSync(
    join(path, 'src/upload/refreshSession.ts'),
    `export async function refreshSession() {
  await fetch('/session/refresh', { method: 'POST' });
}
`,
    'utf8',
  );
  git(['add', '-A'], path);
  git(['commit', '--quiet', '-m', 'wip: retry once after a session expires'], path);
  return git(['rev-parse', 'HEAD'], path);
}
