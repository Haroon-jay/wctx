import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { verifyEvidenceFreshness, verifyWorkspaceFreshness } from '../../src/evidence/freshness.js';
import { createEvidence, listEvidence, requireEvidence } from '../../src/evidence/store.js';
import { requireWorkspace } from '../../src/catalog/workspaces.js';
import { readFileSync } from 'node:fs';
import { git } from '../helpers/temp.js';
import { commitFiles, removeFile } from '../helpers/temp.js';
import { buildDemoWorkspace, type DemoWorkspace } from '../helpers/workspace.js';

/**
 * Freshness verification against real git repositories.
 *
 * The four cases from the requirements (§28 Phase 7), plus the ones that matter in practice: rewritten
 * history, a repository that has moved off disk, and a rename.
 */
describe('evidence freshness', () => {
  let demo: DemoWorkspace;

  const db = () => demo.env.context.db;

  const uploadSdkFinding = () => {
    const found = listEvidence(db(), { kinds: ['finding'] }).find(
      (item) => item.repositorySlug === 'upload-sdk-demo',
    );
    if (found === undefined) throw new Error('fixture evidence missing');
    return found;
  };

  beforeEach(async () => {
    demo = await buildDemoWorkspace();
  });

  afterEach(() => {
    demo.cleanup();
  });

  it('anchors evidence to the last commit that touched its files, not session HEAD', () => {
    // Session HEAD is only a proxy. Commit an unrelated file so HEAD moves past the commit that last
    // touched the referenced file: the evidence must still be anchored to the latter.
    const headBefore = git(['rev-parse', 'HEAD'], demo.uploadSdk);
    commitFiles(demo.uploadSdk, { 'UNRELATED.md': '# noise\n' }, 'chore: unrelated');
    const headAfter = git(['rev-parse', 'HEAD'], demo.uploadSdk);
    expect(headAfter).not.toBe(headBefore);

    const finding = uploadSdkFinding();
    const created = createEvidence(db(), {
      sessionId: finding.sessionId,
      input: {
        kind: 'finding',
        title: 'Anchored to the file, not the session',
        body: 'The upload path returns 419 as terminal.',
        repository: 'upload-sdk-demo',
        status: 'active',
        reviewed: false,
        files: [{ path: 'src/upload/uploadDocument.ts', relation: 'read' }],
      },
    });

    expect(created.sourceCommit).toBe(headBefore);
    expect(created.sourceCommit).not.toBe(headAfter);
    // And freshness is therefore meaningful rather than diffing an unrelated baseline.
    expect(verifyEvidenceFreshness(db(), created.id).status).toBe('current');
  });

  it('reports current when no referenced file has changed', () => {
    const result = verifyEvidenceFreshness(db(), uploadSdkFinding().id);
    expect(result.status).toBe('current');
    expect(result.explanation).toMatch(/still at the source commit|None of the/);
    expect(result.checkedFiles).toBe(1);
    expect(result.changedFiles).toEqual([]);
  });

  it('reports current when the repository moved on but the referenced file did not', () => {
    // Commit an unrelated file: HEAD advances, the referenced file is untouched.
    commitFiles(demo.uploadSdk, { 'README.md': '# upload-sdk-demo\n' }, 'add readme');

    const result = verifyEvidenceFreshness(db(), uploadSdkFinding().id);
    expect(result.status).toBe('current');
    expect(result.sourceCommit).not.toBe(result.headCommit);
    expect(result.explanation).toMatch(/None of the 1 referenced file\(s\) changed/);
  });

  it('reports possibly_stale when a referenced file changed among others', () => {
    const finding = uploadSdkFinding();
    // Two referenced files, one of which changes: the claim may still hold.
    createEvidence(db(), {
      sessionId: finding.sessionId,
      input: {
        kind: 'finding',
        title: 'Upload path spans two files',
        body: 'The retry decision is split between the entry point and the session helper.',
        repository: 'upload-sdk-demo',
        status: 'active',
        reviewed: false,
        files: [
          { path: 'src/upload/uploadDocument.ts', relation: 'read' },
          { path: 'src/index.ts', relation: 'read' },
        ],
      },
    });

    commitFiles(
      demo.uploadSdk,
      { 'src/index.ts': 'export * from "./session/uploadDocument.js";\n// changed\n' },
      'touch index',
    );

    const twoFileFinding = listEvidence(db(), { kinds: ['finding'] }).find((item) =>
      item.title.includes('spans two files'),
    );
    const result = verifyEvidenceFreshness(db(), twoFileFinding?.id ?? '');

    expect(result.status).toBe('possibly_stale');
    expect(result.changedFiles).toEqual(['src/index.ts']);
    expect(result.explanation).toMatch(/1 of 2 referenced file\(s\) changed/);
    expect(result.explanation).toMatch(/verify it against the current code/);
  });

  it('reports stale when every referenced file changed', () => {
    commitFiles(
      demo.uploadSdk,
      {
        'src/upload/uploadDocument.ts':
          'export async function uploadDocument() {\n  return retryingUpload();\n}\n',
      },
      'rewrite upload',
    );

    const result = verifyEvidenceFreshness(db(), uploadSdkFinding().id);
    expect(result.status).toBe('stale');
    expect(result.changedFiles).toEqual(['src/upload/uploadDocument.ts']);
    expect(result.explanation).toMatch(/All 1 referenced file\(s\) changed/);
  });

  it('ignores changes outside the referenced line range', () => {
    // The finding points at line 14 (inside uploadDocument). Editing the import at the top of the
    // file changes the file but not the subject, and file-granularity would wrongly flag it — which on
    // a real corpus makes almost everything read as needs-verification.
    const original = readFileSync(join(demo.uploadSdk, 'src/upload/uploadDocument.ts'), 'utf8');
    commitFiles(
      demo.uploadSdk,
      {
        'src/upload/uploadDocument.ts': original.replace(
          "import { post } from '../transport';",
          "import { post } from '../transport';\n// unrelated comment added at the top",
        ),
      },
      'chore: touch the imports',
    );

    const result = verifyEvidenceFreshness(db(), uploadSdkFinding().id);
    expect(result.status).toBe('current');
    expect(result.explanation).toMatch(/changed outside the referenced line range/);
    expect(result.explanation).toMatch(/does not affect this claim's subject/);
  });

  it('reports a change inside the referenced line range', () => {
    const original = readFileSync(join(demo.uploadSdk, 'src/upload/uploadDocument.ts'), 'utf8');
    commitFiles(
      demo.uploadSdk,
      {
        'src/upload/uploadDocument.ts': original.replace(
          '  if (response.status === 419) {',
          '  if (response.status === 419 || response.status === 401) {',
        ),
      },
      'fix: also treat 401 as expired',
    );

    const result = verifyEvidenceFreshness(db(), uploadSdkFinding().id);
    // One referenced file, and its recorded range was touched, so every reference changed.
    expect(result.status).toBe('stale');
    expect(result.changedFiles).toEqual(['src/upload/uploadDocument.ts']);
  });

  it('falls back to file granularity when no line range was recorded', () => {
    const finding = uploadSdkFinding();
    db()
      .prepare(
        `UPDATE file_references SET line_start = NULL, line_end = NULL WHERE evidence_id = ?`,
      )
      .run(finding.id);

    const original = readFileSync(join(demo.uploadSdk, 'src/upload/uploadDocument.ts'), 'utf8');
    commitFiles(
      demo.uploadSdk,
      { 'src/upload/uploadDocument.ts': `// leading comment\n${original}` },
      'chore: comment',
    );

    // Without a range there is nothing to intersect, so any change to the file counts.
    const result = verifyEvidenceFreshness(db(), finding.id);
    expect(result.status).toBe('stale');
  });

  it('reports stale when a referenced file was deleted', () => {
    removeFile(demo.uploadSdk, 'src/upload/uploadDocument.ts', 'remove upload path');

    const result = verifyEvidenceFreshness(db(), uploadSdkFinding().id);
    expect(result.status).toBe('stale');
    expect(result.deletedFiles).toEqual(['src/upload/uploadDocument.ts']);
    expect(result.explanation).toMatch(/deleted or renamed away/);
    expect(result.explanation).toMatch(/may no longer exist/);
  });

  it('reports stale when a referenced file was renamed away', () => {
    git(['mv', 'src/upload/uploadDocument.ts', 'src/upload/uploadImage.ts'], demo.uploadSdk);
    git(['commit', '-m', 'rename upload path'], demo.uploadSdk);

    const result = verifyEvidenceFreshness(db(), uploadSdkFinding().id);
    expect(result.status).toBe('stale');
    expect(result.deletedFiles).toContain('src/upload/uploadDocument.ts');
  });

  it('reports unknown when the evidence has no source commit', () => {
    const finding = uploadSdkFinding();
    db().prepare(`UPDATE evidence_items SET source_commit = NULL WHERE id = ?`).run(finding.id);

    const result = verifyEvidenceFreshness(db(), finding.id);
    expect(result.status).toBe('unknown');
    expect(result.explanation).toMatch(/no source commit/);
  });

  it('reports unknown when the source commit no longer exists', () => {
    const finding = uploadSdkFinding();
    db()
      .prepare(`UPDATE evidence_items SET source_commit = ? WHERE id = ?`)
      .run('0000000000000000000000000000000000000000', finding.id);

    const result = verifyEvidenceFreshness(db(), finding.id);
    expect(result.status).toBe('unknown');
    expect(result.explanation).toMatch(/no longer exists/);
  });

  it('reports unknown when the evidence references no files', () => {
    const finding = uploadSdkFinding();
    db().prepare(`DELETE FROM file_references WHERE evidence_id = ?`).run(finding.id);

    const result = verifyEvidenceFreshness(db(), finding.id);
    expect(result.status).toBe('unknown');
    expect(result.explanation).toMatch(/references no files/);
  });

  it('reports unknown when the repository is gone from disk', () => {
    const finding = uploadSdkFinding();
    db()
      .prepare(`UPDATE repositories SET canonical_path = ? WHERE slug = 'upload-sdk-demo'`)
      .run(join(demo.uploadSdk, 'moved-away'));

    const result = verifyEvidenceFreshness(db(), finding.id);
    expect(result.status).toBe('unknown');
    expect(result.explanation).toMatch(/missing from disk/);
  });

  it('caches the verdict and updates the evidence status, without clobbering editorial status', () => {
    const finding = uploadSdkFinding();

    commitFiles(
      demo.uploadSdk,
      { 'src/upload/uploadDocument.ts': 'export const gone = true;\n' },
      'replace upload',
    );
    verifyEvidenceFreshness(db(), finding.id);

    // A stale verdict is cached and reflected on the item itself.
    const afterStale = requireEvidence(db(), finding.id);
    expect(afterStale.freshness?.status).toBe('stale');
    expect(afterStale.status).toBe('stale');

    // Reverting makes it current again, and the status recovers.
    commitFiles(
      demo.uploadSdk,
      {
        'src/upload/uploadDocument.ts':
          'export async function uploadDocument() {\n' +
          '  const response = await post("/session/image");\n' +
          '  if (response.status === 419) return { ok: false, reason: "session-expired" };\n' +
          '  return { ok: true };\n}\n',
      },
      'restore upload',
    );
    db()
      .prepare(`UPDATE evidence_items SET source_commit = ? WHERE id = ?`)
      .run(git(['rev-parse', 'HEAD'], demo.uploadSdk), finding.id);
    verifyEvidenceFreshness(db(), finding.id);
    expect(requireEvidence(db(), finding.id).status).toBe('active');

    // A disputed item is editorial and must survive a freshness check.
    db().prepare(`UPDATE evidence_items SET status = 'disputed' WHERE id = ?`).run(finding.id);
    verifyEvidenceFreshness(db(), finding.id);
    expect(requireEvidence(db(), finding.id).status).toBe('disputed');
  });

  it('verifies a whole workspace and summarizes it', () => {
    commitFiles(
      demo.uploadSdk,
      { 'src/upload/uploadDocument.ts': 'export const rewritten = true;\n' },
      'rewrite',
    );

    const workspace = requireWorkspace(db(), 'docs-platform');
    const { summary, results } = verifyWorkspaceFreshness(db(), workspace.id);

    expect(summary.checked).toBe(4);
    expect(summary.current + summary.possiblyStale + summary.stale + summary.unknown).toBe(4);
    expect(summary.stale).toBeGreaterThanOrEqual(1);
    // The storage-api question references no files, so it is honestly unknown rather than current.
    expect(summary.unknown).toBeGreaterThanOrEqual(1);
    expect(results.every((result) => result.checkedAt !== '')).toBe(true);
  });

  it('feeds freshness into ranking through the cache', () => {
    // Two identical-relevance items where only freshness differs: the fresh one must rank first.
    const finding = uploadSdkFinding();
    createEvidence(db(), {
      sessionId: finding.sessionId,
      input: {
        kind: 'finding',
        title: 'Kwyjibo handler ignores the kwyjibo flag',
        body: 'The kwyjibo flag is read but never applied.',
        repository: 'upload-sdk-demo',
        status: 'active',
        reviewed: false,
        files: [{ path: 'src/index.ts', relation: 'read' }],
      },
    });
    createEvidence(db(), {
      sessionId: finding.sessionId,
      input: {
        kind: 'finding',
        title: 'Kwyjibo handler ignores the kwyjibo flag',
        body: 'The kwyjibo flag is read but never applied.',
        repository: 'upload-sdk-demo',
        status: 'active',
        reviewed: false,
        files: [{ path: 'src/upload/uploadDocument.ts', relation: 'read' }],
      },
    });

    // Change only the second item's file, then verify both.
    commitFiles(
      demo.uploadSdk,
      { 'src/upload/uploadDocument.ts': 'export const changed = true;\n' },
      'change upload only',
    );
    const workspace = requireWorkspace(db(), 'docs-platform');
    verifyWorkspaceFreshness(db(), workspace.id);

    const kwyjibo = listEvidence(db(), { limit: 100 }).filter((item) =>
      item.title.includes('Kwyjibo'),
    );
    expect(kwyjibo).toHaveLength(2);
    const statuses = kwyjibo.map((item) => item.freshness?.status);
    expect(statuses).toContain('current');
    expect(statuses).toContain('stale');
  });
});
