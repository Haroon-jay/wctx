import { describe, expect, it } from 'vitest';
import { contentHash, isValidSlug, newId, slugify } from '../../src/shared/ids.js';
import { daysBetween, relativeAge, toIso } from '../../src/shared/time.js';
import { EXIT_CODES, toWctxError, WctxError } from '../../src/shared/errors.js';

describe('ids', () => {
  it('prefixes generated ids and keeps them unique', () => {
    const a = newId('ev');
    const b = newId('ev');
    expect(a.startsWith('ev_')).toBe(true);
    expect(a).not.toBe(b);
  });

  it('slugifies human text deterministically', () => {
    expect(slugify('Docs UI (demo)')).toBe('docs-ui-demo');
    expect(slugify('  Upload SDK  ')).toBe('upload-sdk');
    expect(slugify('storage_api')).toBe('storage-api');
    expect(slugify('--- ---')).toBe('unnamed');
    expect(slugify('Ünïcodé Repo')).toBe('unicode-repo');
    expect(slugify('a'.repeat(200)).length).toBeLessThanOrEqual(64);
  });

  it('validates slugs', () => {
    expect(isValidSlug('docs-platform')).toBe(true);
    expect(isValidSlug('a')).toBe(true);
    expect(isValidSlug('Verify')).toBe(false);
    expect(isValidSlug('-leading')).toBe(false);
    expect(isValidSlug('trailing-')).toBe(false);
    expect(isValidSlug('has space')).toBe(false);
    expect(isValidSlug('')).toBe(false);
  });

  it('hashes content stably', () => {
    expect(contentHash('abc')).toBe(contentHash('abc'));
    expect(contentHash('abc')).not.toBe(contentHash('abd'));
    expect(contentHash('abc')).toHaveLength(32);
  });
});

describe('time', () => {
  it('normalizes timestamps to ISO, including unix seconds and millis', () => {
    expect(toIso('2026-08-13T00:00:00Z')).toBe('2026-08-13T00:00:00.000Z');
    expect(toIso(1_755_000_000)).toBe(new Date(1_755_000_000_000).toISOString());
    expect(toIso(1_755_000_000_000)).toBe(new Date(1_755_000_000_000).toISOString());
    expect(toIso('not a date')).toBeUndefined();
    expect(toIso('')).toBeUndefined();
    expect(toIso(undefined)).toBeUndefined();
  });

  it('computes whole days between timestamps', () => {
    expect(daysBetween('2026-08-01T00:00:00Z', '2026-08-11T00:00:00Z')).toBe(10);
    expect(daysBetween(undefined, '2026-08-11T00:00:00Z')).toBe(0);
  });

  it('formats relative ages compactly', () => {
    const from = '2026-08-13T12:00:00Z';
    expect(relativeAge('2026-08-13T11:59:30Z', from)).toBe('just now');
    expect(relativeAge('2026-08-13T11:30:00Z', from)).toBe('30m ago');
    expect(relativeAge('2026-08-13T06:00:00Z', from)).toBe('6h ago');
    expect(relativeAge('2026-08-10T12:00:00Z', from)).toBe('3d ago');
    expect(relativeAge('2026-05-13T12:00:00Z', from)).toBe('3mo ago');
    expect(relativeAge(undefined, from)).toBe('unknown');
  });
});

describe('errors', () => {
  it('maps codes to stable exit codes', () => {
    expect(new WctxError('NOT_FOUND', 'x').exitCode).toBe(EXIT_CODES.NOT_FOUND);
    expect(new WctxError('DUPLICATE', 'x').exitCode).toBe(EXIT_CODES.DUPLICATE);
  });

  it('wraps unknown throwables', () => {
    expect(toWctxError(new Error('boom')).code).toBe('INTERNAL');
    expect(toWctxError('boom').message).toBe('boom');
    const original = new WctxError('NOT_FOUND', 'gone');
    expect(toWctxError(original)).toBe(original);
  });

  it('serializes to a stable JSON shape', () => {
    const json = new WctxError('INVALID_INPUT', 'bad', { hint: 'try again' }).toJSON();
    expect(json).toMatchObject({
      error: { code: 'INVALID_INPUT', message: 'bad', hint: 'try again' },
    });
  });
});
