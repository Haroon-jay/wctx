import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openContext, type Context } from '../../src/db/connection.js';

/**
 * Test helpers. Each test gets its own data directory and its own throwaway git repositories, so
 * tests never touch the developer's real `~/.workspace-evidence`.
 */

export function tempDir(prefix = 'wctx-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export interface TestEnv {
  dataDir: string;
  context: Context;
  cleanup(): void;
}

export function createTestEnv(): TestEnv {
  const dataDir = tempDir();
  const context = openContext({ dataDir, create: true });
  return {
    dataDir,
    context,
    cleanup: () => {
      context.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

export function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: GIT_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** Creates a git repository with one commit per `files` entry, returning the repository path. */
export function createGitRepo(
  name: string,
  files: Record<string, string>,
  options: { parent?: string; message?: string } = {},
): string {
  const parent = options.parent ?? tempDir('wctx-repos-');
  const repoPath = join(parent, name);
  mkdirSync(repoPath, { recursive: true });
  git(['init', '--initial-branch=main'], repoPath);
  writeFiles(repoPath, files);
  git(['add', '-A'], repoPath);
  git(['commit', '-m', options.message ?? 'initial commit'], repoPath);
  return repoPath;
}

export function writeFiles(repoPath: string, files: Record<string, string>): void {
  for (const [relative, content] of Object.entries(files)) {
    const target = join(repoPath, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
}

/** Writes files and commits them, returning the new HEAD sha. */
export function commitFiles(
  repoPath: string,
  files: Record<string, string>,
  message = 'update',
): string {
  writeFiles(repoPath, files);
  git(['add', '-A'], repoPath);
  git(['commit', '-m', message], repoPath);
  return git(['rev-parse', 'HEAD'], repoPath);
}

export function removeFile(repoPath: string, relative: string, message = 'remove'): string {
  git(['rm', '-q', relative], repoPath);
  git(['commit', '-m', message], repoPath);
  return git(['rev-parse', 'HEAD'], repoPath);
}
