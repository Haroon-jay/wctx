import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths, resolveHome } from '../../src/config/index.js';
import { tempDir } from '../helpers/temp.js';

/**
 * Data-directory resolution, including the pre-rename fallbacks.
 *
 * These exist because the rename to `wctx` orphaned a real store twice over: the directory moved from
 * `~/.workspace-evidence` to `~/.wctx`, and the database file from `workspace-evidence.db` to
 * `wctx.db`. Only fixing the first left an existing store reporting "database missing" while full of
 * data. Silently relocating somebody's database is a worse failure than reading from where they put
 * it, so both legacy names are resolved rather than migrated.
 */
describe('data directory resolution', () => {
  it('prefers an explicit --data-dir over everything else', () => {
    const dir = tempDir('wctx-explicit-');
    expect(resolveHome(dir)).toBe(dir);
  });

  it('uses the current database name in a fresh directory', () => {
    const dir = tempDir('wctx-fresh-');
    expect(paths(dir).db).toBe(join(dir, 'wctx.db'));
  });

  it('uses the legacy database name when that is the file that exists', () => {
    const dir = tempDir('wctx-legacy-db-');
    writeFileSync(join(dir, 'workspace-evidence.db'), '', 'utf8');
    expect(paths(dir).db).toBe(join(dir, 'workspace-evidence.db'));
  });

  it('prefers the current name when both exist', () => {
    const dir = tempDir('wctx-both-');
    writeFileSync(join(dir, 'workspace-evidence.db'), '', 'utf8');
    writeFileSync(join(dir, 'wctx.db'), '', 'utf8');
    expect(paths(dir).db).toBe(join(dir, 'wctx.db'));
  });

  it('honours WCTX_HOME ahead of the legacy variable', () => {
    const current = tempDir('wctx-home-');
    const legacy = tempDir('wctx-legacy-home-');
    const saved = { ...process.env };
    try {
      process.env.WCTX_HOME = current;
      process.env.WORKSPACE_EVIDENCE_HOME = legacy;
      expect(resolveHome()).toBe(current);

      delete process.env.WCTX_HOME;
      expect(resolveHome()).toBe(legacy);
    } finally {
      delete process.env.WCTX_HOME;
      delete process.env.WORKSPACE_EVIDENCE_HOME;
      if (saved.WCTX_HOME !== undefined) process.env.WCTX_HOME = saved.WCTX_HOME;
      if (saved.WORKSPACE_EVIDENCE_HOME !== undefined) {
        process.env.WORKSPACE_EVIDENCE_HOME = saved.WORKSPACE_EVIDENCE_HOME;
      }
    }
  });

  it('derives every subdirectory from the resolved home', () => {
    const dir = tempDir('wctx-subdirs-');
    mkdirSync(dir, { recursive: true });
    const resolved = paths(dir);
    expect(resolved.transcripts).toBe(join(dir, 'transcripts'));
    expect(resolved.redacted).toBe(join(dir, 'redacted'));
    expect(resolved.configFile).toBe(join(dir, 'config.json'));
  });
});
