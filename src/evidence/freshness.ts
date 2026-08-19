import { existsSync } from 'node:fs';
import type { Db } from '../db/connection.js';
import { getRepositoryById } from '../catalog/repositories.js';
import {
  changedFilesBetween,
  changedLineRanges,
  commitExists,
  fileExistsAtCommit,
  headCommit,
  isGitAvailable,
  rangesOverlap,
} from '../git/repository.js';
import { nowIso } from '../shared/time.js';
import { requireEvidence } from './store.js';
import type { FreshnessStatus } from './schema.js';

/**
 * Git-based staleness verification.
 *
 * The question this answers is narrow and answerable: **have the files this claim depends on
 * changed since the commit the claim was made at?** It deliberately does not attempt to decide
 * whether the *claim* is still true — that needs reading the code, which is the agent's job, and a
 * tool that pretended otherwise would be the exact kind of confident-but-wrong context this project
 * exists to avoid.
 *
 * Verdicts:
 * - `current`        — the referenced files are unchanged between the source commit and HEAD.
 * - `possibly_stale` — at least one referenced file changed. The lead is still useful; verify it.
 *                      When a reference records a line range, only changes *overlapping that range*
 *                      count — otherwise any edit in a large file flags every finding about it, and a
 *                      signal that always fires gets ignored.
 * - `stale`          — a referenced file was deleted or renamed away, or every referenced file
 *                      changed. The claim's subject may no longer exist.
 * - `unknown`        — we cannot tell: no source commit, no repository on disk, the commit is gone
 *                      (rebased or pruned), no file references, or git is unavailable.
 *
 * `unknown` is a first-class answer, not a failure. Reporting it honestly is more useful than
 * guessing `current`.
 */

export interface FreshnessResult {
  evidenceId: string;
  status: FreshnessStatus;
  explanation: string;
  /** Absolute path of the repository the diff ran in, so callers can emit openable locations. */
  repositoryPath?: string;
  sourceCommit?: string;
  headCommit?: string;
  changedFiles: string[];
  deletedFiles: string[];
  checkedFiles: number;
  checkedAt: string;
}

export function verifyEvidenceFreshness(db: Db, evidenceId: string): FreshnessResult {
  const evidence = requireEvidence(db, evidenceId);
  const checkedAt = nowIso();

  const base: FreshnessResult = {
    evidenceId: evidence.id,
    status: 'unknown',
    explanation: '',
    changedFiles: [],
    deletedFiles: [],
    checkedFiles: 0,
    checkedAt,
  };

  const unknown = (explanation: string): FreshnessResult => {
    const result = { ...base, explanation };
    persist(db, result);
    return result;
  };

  if (!isGitAvailable()) {
    return unknown('git is not available on PATH, so freshness cannot be determined.');
  }
  if (evidence.sourceCommit === undefined) {
    return unknown(
      'This evidence has no source commit, so there is no baseline to compare against. It was ' +
        'probably imported from a session with no git context.',
    );
  }
  if (evidence.repositoryId === undefined) {
    return unknown(
      'This evidence is not attributed to a registered repository, so its files cannot be located.',
    );
  }

  const repository = getRepositoryById(db, evidence.repositoryId);
  if (repository === undefined) {
    return unknown('The repository this evidence refers to is no longer registered.');
  }
  if (!existsSync(repository.path)) {
    return unknown(`The repository directory is missing from disk: ${repository.path}`);
  }

  base.repositoryPath = repository.path;
  const head = headCommit(repository.path);
  if (head === undefined) {
    return unknown(`Could not read HEAD in ${repository.slug}.`);
  }
  base.headCommit = head;
  base.sourceCommit = evidence.sourceCommit;

  if (!commitExists(repository.path, evidence.sourceCommit)) {
    // Rebased, squashed, or pruned history. Guessing here would be actively misleading.
    return unknown(
      `The source commit ${evidence.sourceCommit.slice(0, 7)} no longer exists in ${repository.slug} ` +
        '(history was probably rewritten), so no comparison is possible.',
    );
  }

  // Only files attributed to this repository can be compared; a reference to a file elsewhere is
  // still recorded but is not evidence about this repository's state.
  const referenced = evidence.files.filter(
    (file) => file.repositorySlug === undefined || file.repositorySlug === repository.slug,
  );

  if (referenced.length === 0) {
    return unknown(
      'This evidence references no files in its repository, so there is nothing to diff. Treat ' +
        'it as unverified.',
    );
  }

  if (evidence.sourceCommit === head) {
    const result: FreshnessResult = {
      ...base,
      status: 'current',
      checkedFiles: referenced.length,
      explanation: `The repository is still at the source commit ${head.slice(0, 7)}; nothing has changed.`,
    };
    persist(db, result);
    return result;
  }

  const diff = changedFilesBetween(repository.path, evidence.sourceCommit, head);
  if (diff === undefined) {
    return unknown(
      `Could not diff ${evidence.sourceCommit.slice(0, 7)}..${head.slice(0, 7)} in ${repository.slug}.`,
    );
  }

  const changedByPath = new Map(diff.map((file) => [file.path, file.status]));
  const changed: string[] = [];
  const deleted: string[] = [];
  /** Files that changed, but not within the lines this evidence actually points at. */
  const changedElsewhere: string[] = [];

  for (const file of referenced) {
    const status = changedByPath.get(file.path);
    if (status === undefined) continue;

    const gone =
      status === 'D' || (status === 'R' && !existsSync(`${repository.path}/${file.path}`));
    if (gone) {
      changed.push(file.path);
      deleted.push(file.path);
      continue;
    }

    // File-granularity makes almost everything read as needs-verification on a real corpus: any edit
    // anywhere in a 300-line file flags a finding about one function in it. When the reference records
    // a line range, intersect it with the diff hunks so the verdict is about the *subject* rather than
    // the file. A signal that always fires gets ignored.
    if (file.lineStart !== undefined) {
      const ranges = changedLineRanges(repository.path, evidence.sourceCommit, head, file.path);
      if (ranges !== undefined) {
        const recorded = { start: file.lineStart, end: file.lineEnd ?? file.lineStart };
        const touched = ranges.some((range) => rangesOverlap(range, recorded));
        if (!touched) {
          changedElsewhere.push(file.path);
          continue;
        }
      }
      // ranges === undefined means the diff could not be read; fall through and treat the file as
      // changed rather than silently claiming the subject is untouched.
    }

    changed.push(file.path);
  }

  // A path that exists at the source commit but not now, and that the diff did not report (for
  // instance because it was removed in a merge), is also a deletion.
  for (const file of referenced) {
    if (deleted.includes(file.path)) continue;
    const existedBefore = fileExistsAtCommit(repository.path, evidence.sourceCommit, file.path);
    const existsNow = existsSync(`${repository.path}/${file.path}`);
    if (existedBefore && !existsNow) {
      if (!changed.includes(file.path)) changed.push(file.path);
      deleted.push(file.path);
    }
  }

  const status: FreshnessStatus =
    deleted.length > 0 || (changed.length > 0 && changed.length === referenced.length)
      ? 'stale'
      : changed.length > 0
        ? 'possibly_stale'
        : 'current';

  const shortRange = `${evidence.sourceCommit.slice(0, 7)}..${head.slice(0, 7)}`;
  const elsewhereNote =
    changedElsewhere.length === 0
      ? ''
      : ` ${changedElsewhere.length} file(s) changed outside the referenced line range ` +
        `(${changedElsewhere.join(', ')}), which does not affect this claim's subject.`;
  const explanation =
    status === 'current'
      ? `None of the ${referenced.length} referenced file(s) changed in ${shortRange}.${elsewhereNote}`
      : status === 'stale'
        ? deleted.length > 0
          ? `${deleted.length} referenced file(s) were deleted or renamed away in ${shortRange}: ` +
            `${deleted.join(', ')}. The subject of this claim may no longer exist.`
          : `All ${referenced.length} referenced file(s) changed in ${shortRange}. Re-read the code ` +
            `before relying on this.${elsewhereNote}`
        : `${changed.length} of ${referenced.length} referenced file(s) changed in ${shortRange}: ` +
          `${changed.join(', ')}. The claim may still hold, but verify it against the current code.` +
          elsewhereNote;

  const result: FreshnessResult = {
    ...base,
    status,
    explanation,
    changedFiles: changed,
    deletedFiles: deleted,
    checkedFiles: referenced.length,
  };
  persist(db, result);
  return result;
}

/**
 * Caches the verdict.
 *
 * Recomputing is cheap for one item but not for a whole workspace: `workspace_overview` reports a
 * stale count, and shelling out to git once per evidence item would make an orientation call
 * expensive. The cache is also what lets freshness participate in ranking without a git call per
 * candidate.
 */
function persist(db: Db, result: FreshnessResult): void {
  db.prepare(
    `INSERT INTO freshness_checks
       (evidence_id, status, checked_at, source_commit, head_commit, changed_files, deleted_files, explanation)
     VALUES (@evidenceId, @status, @checkedAt, @sourceCommit, @headCommit, @changed, @deleted, @explanation)
     ON CONFLICT (evidence_id) DO UPDATE SET
       status = excluded.status,
       checked_at = excluded.checked_at,
       source_commit = excluded.source_commit,
       head_commit = excluded.head_commit,
       changed_files = excluded.changed_files,
       deleted_files = excluded.deleted_files,
       explanation = excluded.explanation`,
  ).run({
    evidenceId: result.evidenceId,
    status: result.status,
    checkedAt: result.checkedAt,
    sourceCommit: result.sourceCommit ?? null,
    headCommit: result.headCommit ?? null,
    changed: JSON.stringify(result.changedFiles),
    deleted: JSON.stringify(result.deletedFiles),
    explanation: result.explanation,
  });

  // A stale verdict also updates the evidence's own status, so a plain `evidence list` shows it
  // without a join. `active` is never overwritten by a `current` verdict — status carries editorial
  // meaning (disputed, superseded) that freshness must not clobber.
  if (result.status === 'stale') {
    db.prepare(`UPDATE evidence_items SET status = 'stale' WHERE id = ? AND status = 'active'`).run(
      result.evidenceId,
    );
  } else if (result.status === 'current') {
    db.prepare(`UPDATE evidence_items SET status = 'active' WHERE id = ? AND status = 'stale'`).run(
      result.evidenceId,
    );
  }
}

export interface WorkspaceFreshnessSummary {
  checked: number;
  current: number;
  possiblyStale: number;
  stale: number;
  unknown: number;
}

/** Verifies every active evidence item in a workspace. Used by `wctx evidence verify --all`. */
export function verifyWorkspaceFreshness(
  db: Db,
  workspaceId: string,
  limit = 200,
): { results: FreshnessResult[]; summary: WorkspaceFreshnessSummary } {
  const ids = db
    .prepare<[string, string, number], { id: string }>(
      `SELECT e.id
         FROM evidence_items e
         LEFT JOIN sessions s ON s.id = e.session_id
        WHERE (e.workspace_id = ? OR s.workspace_id = ?)
        ORDER BY e.created_at DESC
        LIMIT ?`,
    )
    .all(workspaceId, workspaceId, limit)
    .map((row) => row.id);

  const results = ids.map((id) => verifyEvidenceFreshness(db, id));
  return {
    results,
    summary: {
      checked: results.length,
      current: results.filter((result) => result.status === 'current').length,
      possiblyStale: results.filter((result) => result.status === 'possibly_stale').length,
      stale: results.filter((result) => result.status === 'stale').length,
      unknown: results.filter((result) => result.status === 'unknown').length,
    },
  };
}
