import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import { WctxError } from '../shared/errors.js';

/**
 * Thin, synchronous git wrapper.
 *
 * Everything goes through `execFileSync` with an argument array — never a shell string — so a
 * repository path or branch name containing shell metacharacters cannot become code execution.
 */

export interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export function git(args: string[], cwd?: string): GitExecResult {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trim(), stderr: '' };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (err.stdout ?? '').trim(),
      stderr: (err.stderr ?? err.message ?? '').trim(),
    };
  }
}

export function isGitAvailable(): boolean {
  return git(['--version']).ok;
}

export function gitVersion(): string | undefined {
  const result = git(['--version']);
  return result.ok ? result.stdout : undefined;
}

/**
 * Canonicalizes a filesystem path: absolute, symlinks resolved, no trailing separator.
 *
 * This is the deduplication key for repositories. Without realpath, `/tmp/x` and
 * `/private/tmp/x` on macOS register as two repositories and split one repository's evidence in
 * half.
 */
export function canonicalizePath(input: string): string {
  const absolute = resolve(isAbsolute(input) ? input : resolve(process.cwd(), input));

  // realpath only works on paths that exist, but we are routinely handed paths that do not: a file
  // a session touched and later deleted, or a directory inside a repository we only know by name.
  // Resolve the longest existing ancestor and re-attach the remainder, so
  // /var/folders/x/deleted.ts and /private/var/folders/x/deleted.ts still compare equal on macOS.
  const suffix: string[] = [];
  let candidate = absolute;
  for (;;) {
    try {
      const resolved = realpathSync(candidate);
      const out = suffix.length === 0 ? resolved : `${resolved}${sep}${suffix.join(sep)}`;
      return out.length > 1 && out.endsWith(sep) ? out.slice(0, -1) : out;
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) {
        // Reached the filesystem root without finding anything that exists.
        return absolute.length > 1 && absolute.endsWith(sep) ? absolute.slice(0, -1) : absolute;
      }
      suffix.unshift(basename(candidate));
      candidate = parent;
    }
  }
}

/** Walks up from `path` to the repository root, or undefined when not inside a git repository. */
export function findRepositoryRoot(path: string): string | undefined {
  const start = canonicalizePath(path);
  if (!existsSync(start)) return undefined;
  const result = git(['rev-parse', '--show-toplevel'], start);
  if (!result.ok || result.stdout === '') return undefined;
  return canonicalizePath(result.stdout);
}

export function isGitRepository(path: string): boolean {
  return findRepositoryRoot(path) !== undefined;
}

export function headCommit(repoPath: string): string | undefined {
  const result = git(['rev-parse', 'HEAD'], repoPath);
  return result.ok && result.stdout !== '' ? result.stdout : undefined;
}

export function shortCommit(sha: string | undefined): string | undefined {
  return sha === undefined ? undefined : sha.slice(0, 7);
}

export function currentBranch(repoPath: string): string | undefined {
  const result = git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath);
  return result.ok && result.stdout !== '' && result.stdout !== 'HEAD' ? result.stdout : undefined;
}

export function remoteUrl(repoPath: string): string | undefined {
  const result = git(['remote', 'get-url', 'origin'], repoPath);
  return result.ok && result.stdout !== '' ? result.stdout : undefined;
}

/**
 * Best-effort default branch: the remote's HEAD symref when a remote exists, otherwise the
 * current branch. Never throws — a fresh repository with no remote is normal.
 */
export function defaultBranch(repoPath: string): string | undefined {
  const symref = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repoPath);
  if (symref.ok && symref.stdout.includes('/')) {
    return symref.stdout.split('/').slice(1).join('/');
  }
  return currentBranch(repoPath);
}

export function commitExists(repoPath: string, sha: string): boolean {
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) return false;
  return git(['cat-file', '-e', `${sha}^{commit}`], repoPath).ok;
}

/**
 * The last commit that touched any of `paths`, or undefined when none did.
 *
 * This is what a claim about specific code should be anchored to. Session HEAD is only a proxy: a
 * session that spans two branches, or that reads a file nobody has touched in months, gets stamped
 * with a commit that has nothing to do with the claim — and freshness then compares the wrong
 * baseline. Asking git which commit last touched the referenced files answers the question directly.
 */
export function lastCommitTouching(repoPath: string, paths: string[]): string | undefined {
  const relative = paths.filter((path) => path.trim() !== '');
  if (relative.length === 0) return undefined;
  const result = git(['log', '-1', '--format=%H', '--', ...relative], repoPath);
  return result.ok && /^[0-9a-f]{40}$/.test(result.stdout) ? result.stdout : undefined;
}

export function commitTimestamp(repoPath: string, sha: string): string | undefined {
  const result = git(['show', '-s', '--format=%cI', sha], repoPath);
  return result.ok && result.stdout !== '' ? result.stdout : undefined;
}

export interface ChangedFile {
  path: string;
  /** git status letter: A added, M modified, D deleted, R renamed, … */
  status: string;
}

/**
 * Files changed between two commits, repository-relative. `to` defaults to HEAD.
 * Returns undefined when the diff cannot be computed (missing commit, not a repository).
 */
export function changedFilesBetween(
  repoPath: string,
  from: string,
  to = 'HEAD',
): ChangedFile[] | undefined {
  const result = git(['diff', '--name-status', '-M', `${from}..${to}`], repoPath);
  if (!result.ok) return undefined;
  if (result.stdout === '') return [];
  const files: ChangedFile[] = [];
  for (const line of result.stdout.split('\n')) {
    const parts = line.split('\t');
    const status = parts[0];
    if (status === undefined) continue;
    // Renames look like: R100\told/path\tnew/path — record both sides so a reference to the old
    // path is still recognised as changed.
    if (status.startsWith('R') && parts.length >= 3) {
      const oldPath = parts[1];
      const newPath = parts[2];
      if (oldPath !== undefined) files.push({ path: oldPath, status: 'R' });
      if (newPath !== undefined) files.push({ path: newPath, status: 'R' });
      continue;
    }
    const path = parts[1];
    if (path !== undefined) files.push({ path, status: status.charAt(0) });
  }
  return files;
}

export interface LineRange {
  start: number;
  end: number;
}

/**
 * Line ranges that changed in one file between two commits, expressed on the **old** side.
 *
 * Old-side numbering is what matters here: a recorded line range refers to the file as it was at the
 * source commit, so intersecting it with new-side numbers would compare two different coordinate
 * systems and drift by the size of every edit above it.
 *
 * `-U0` makes each hunk header exactly the changed span. Returns undefined when the diff cannot be
 * computed, which callers must treat as "unknown", not "unchanged".
 */
export function changedLineRanges(
  repoPath: string,
  from: string,
  to: string,
  filePath: string,
): LineRange[] | undefined {
  const result = git(['diff', '-U0', `${from}..${to}`, '--', filePath], repoPath);
  if (!result.ok) return undefined;

  const ranges: LineRange[] = [];
  // @@ -oldStart,oldCount +newStart,newCount @@
  const pattern = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm;
  for (const match of result.stdout.matchAll(pattern)) {
    const start = Number.parseInt(match[1] ?? '0', 10);
    const count = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
    // A pure insertion reports count 0 at the line *after* which content was added; treat it as
    // touching that boundary line so an insertion inside a recorded range still counts.
    ranges.push(count === 0 ? { start, end: start + 1 } : { start, end: start + count - 1 });
  }
  return ranges;
}

export const rangesOverlap = (a: LineRange, b: LineRange): boolean =>
  a.start <= b.end && b.start <= a.end;

export function fileExistsAtCommit(repoPath: string, sha: string, filePath: string): boolean {
  return git(['cat-file', '-e', `${sha}:${filePath}`], repoPath).ok;
}

export function requireGit(): void {
  if (!isGitAvailable()) {
    throw new WctxError('GIT_UNAVAILABLE', 'git was not found on PATH', {
      hint: 'Install git, or ensure it is on PATH for this shell.',
    });
  }
}

/** Snapshot of a repository's current git state, used at registration and import time. */
export interface GitSnapshot {
  root: string;
  head?: string;
  branch?: string;
  remote?: string;
  defaultBranch?: string;
}

export function snapshot(path: string): GitSnapshot | undefined {
  const root = findRepositoryRoot(path);
  if (root === undefined) return undefined;
  const snap: GitSnapshot = { root };
  const head = headCommit(root);
  if (head !== undefined) snap.head = head;
  const branch = currentBranch(root);
  if (branch !== undefined) snap.branch = branch;
  const remote = remoteUrl(root);
  if (remote !== undefined) snap.remote = remote;
  const def = defaultBranch(root);
  if (def !== undefined) snap.defaultBranch = def;
  return snap;
}
