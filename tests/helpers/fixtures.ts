import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tempDir } from './temp.js';

const here = dirname(fileURLToPath(import.meta.url));

export const fixturePath = (name: string): string => join(here, '..', 'fixtures', name);

/**
 * Fixtures store repository paths as `__PLACEHOLDER__` tokens because a transcript's value comes
 * from its absolute paths, and those are only known once temporary repositories exist. This
 * renders a fixture into a real file with the placeholders substituted.
 */
export function renderFixture(name: string, replacements: Record<string, string>): string {
  let content = readFileSync(fixturePath(name), 'utf8');
  for (const [token, value] of Object.entries(replacements)) {
    content = content.replaceAll(token, value);
  }
  const target = join(tempDir('wctx-fixture-'), name);
  writeFileSync(target, content, 'utf8');
  return target;
}
