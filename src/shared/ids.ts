import { randomUUID, createHash } from 'node:crypto';

/**
 * Prefixed identifiers. The prefix makes an id self-describing in logs, MCP responses, and error
 * messages, which matters because agents pass ids back to us verbatim.
 */
export type IdPrefix = 'ws' | 'repo' | 'ses' | 'ev' | 'ref' | 'rel';

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

export function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Stable short hash used for content-based deduplication of imported sessions. */
export function contentHash(input: string): string {
  return sha256(input).slice(0, 32);
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$|^[a-z0-9]$/;

export function isValidSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug);
}

/**
 * Derives a slug from arbitrary text. Deliberately lossy and deterministic: `Docs UI (demo)`
 * and `docs-ui-demo` collapse to the same slug, which is what makes duplicate detection useful.
 */
export function slugify(input: string): string {
  const slug = input
    .normalize('NFKD')
    // Drop the combining marks NFKD just separated out, so "Ünïcodé" becomes "unicode"
    // rather than "u-ni-code".
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return slug.length > 0 ? slug : 'unnamed';
}
