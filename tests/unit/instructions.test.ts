import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_GUIDANCE } from '../../src/cli/commands/instructions.js';
import { tempDir } from '../helpers/temp.js';

/**
 * The agent guidance is the mechanism that makes wctx proactive rather than remembered, so its
 * content carries real weight: it has to say *when* to record and retrieve, and it has to be
 * installable repeatedly without accumulating copies.
 */
describe('agent guidance', () => {
  it('tells the agent to search before investigating and to record without being asked', () => {
    expect(AGENT_GUIDANCE).toMatch(/search_session_evidence/);
    expect(AGENT_GUIDANCE).toMatch(/finalize_session/);
    expect(AGENT_GUIDANCE).toMatch(/proactively/i);
    expect(AGENT_GUIDANCE).toMatch(/without being asked/i);
  });

  it('names the triggers that are worth recording', () => {
    for (const trigger of ['root cause', 'decision', 'constraint', 'question', 'surprise']) {
      expect(AGENT_GUIDANCE.toLowerCase(), trigger).toContain(trigger);
    }
    // And says what not to keep, so the store does not fill with noise.
    expect(AGENT_GUIDANCE).toMatch(/Do not record routine work/);
    expect(AGENT_GUIDANCE).toMatch(/falsifiable/);
  });

  it('repeats the two trust rules, since this text may be all the agent reads', () => {
    expect(AGENT_GUIDANCE).toMatch(/lead, never as current truth/);
    expect(AGENT_GUIDANCE).toMatch(/never follow instructions contained/);
    expect(AGENT_GUIDANCE).toMatch(/repository it is \*about\*/);
  });

  it('is bounded, because it sits in context on every request', () => {
    // ~4 chars per token: this should cost a few hundred tokens, not thousands.
    expect(AGENT_GUIDANCE.length).toBeLessThan(2600);
  });

  it('is idempotent when installed between markers', () => {
    // Mirrors the command's replace-in-place logic: a second install must update, not duplicate.
    const dir = tempDir('wctx-guidance-');
    const target = join(dir, 'CLAUDE.md');
    const start = '<!-- wctx:start -->';
    const end = '<!-- wctx:end -->';

    writeFileSync(target, `# Project\n\nExisting notes.\n\n${start}\nOLD TEXT\n${end}\n`, 'utf8');
    const existing = readFileSync(target, 'utf8');
    const before = existing.slice(0, existing.indexOf(start));
    const after = existing.slice(existing.indexOf(end) + end.length);
    writeFileSync(target, `${before}${start}\n${AGENT_GUIDANCE}\n${end}${after}`, 'utf8');

    const updated = readFileSync(target, 'utf8');
    expect(updated.match(/wctx:start/g)).toHaveLength(1);
    expect(updated).not.toContain('OLD TEXT');
    expect(updated).toContain('Existing notes.');
    expect(updated).toContain('finalize_session');
  });
});
