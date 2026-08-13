import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { WctxError } from '../shared/errors.js';
import { summarizeActivity } from '../sessions/normalize.js';
import type { NormalizedSession } from '../sessions/schema.js';
import { EvidenceInput, FinalizeSessionInput, type EvidenceKind } from './schema.js';

/**
 * Evidence extraction providers.
 *
 * The split between deterministic and structured extraction is the honest core of this project:
 *
 * - **Deterministic** facts (files, tools, commands, errors, commits) are always correct and never
 *   need a model. `DeterministicExtractor` produces those, plus an activity summary.
 * - **Structured** claims (findings, decisions, unresolved questions) require judgement. They come
 *   from the agent itself via `finalize_session`, from a fixture, or from an optional LLM. The core
 *   product must work with none of those available, and it does: a session still contributes
 *   provenance and activity.
 *
 * What this deliberately does **not** do is invent findings from a transcript with heuristics. A
 * regex that looks for "I found that" would produce confident nonsense, and confident nonsense is
 * exactly what this project's trust model exists to prevent.
 */

export interface ExtractedEvidenceBundle {
  summary?: string;
  items: EvidenceInput[];
  /** Identifier recorded on each row, e.g. `deterministic` or `fixture:session-a.json`. */
  extractor: string;
  /** Whether a human or agent should review these before they are treated as trusted context. */
  needsReview: boolean;
}

export interface EvidenceExtractor {
  readonly id: string;
  extract(session: NormalizedSession): Promise<ExtractedEvidenceBundle>;
}

/**
 * Produces only what can be derived without judgement: a factual activity summary, and a `change`
 * item per modified file when the session actually modified anything.
 *
 * Nothing here is a claim about *why* something happens, so nothing here needs review.
 */
export class DeterministicExtractor implements EvidenceExtractor {
  readonly id = 'deterministic';

  extract(session: NormalizedSession): Promise<ExtractedEvidenceBundle> {
    const activity = summarizeActivity(session.events);
    const touched = [...activity.filesEdited, ...activity.filesWritten];

    const parts: string[] = [];
    if (activity.filesRead.length > 0) parts.push(`read ${activity.filesRead.length} file(s)`);
    if (touched.length > 0) parts.push(`modified ${touched.length} file(s)`);
    if (activity.commands.length > 0) parts.push(`ran ${activity.commands.length} command(s)`);
    if (activity.searches.length > 0) parts.push(`ran ${activity.searches.length} search(es)`);
    if (activity.errors > 0) parts.push(`hit ${activity.errors} error(s)`);

    const summary =
      parts.length === 0
        ? `Session "${session.title}" recorded ${session.messages.length} message(s) and no tool activity.`
        : `Session "${session.title}" ${parts.join(', ')}.`;

    const items: EvidenceInput[] =
      touched.length === 0
        ? []
        : [
            EvidenceInput.parse({
              kind: 'change' satisfies EvidenceKind,
              title: `Files changed during: ${session.title}`.slice(0, 300),
              body:
                `This session modified the following files. Recorded deterministically from tool ` +
                `calls, with no interpretation of intent:\n\n${touched.map((path) => `- ${path}`).join('\n')}`,
              files: touched.slice(0, 50).map((path) => ({ path, relation: 'modified' as const })),
              reviewed: true,
            }),
          ];

    return Promise.resolve({ summary, items, extractor: this.id, needsReview: false });
  }
}

const FixtureFileSchema = z.object({
  summary: z.string().optional(),
  findings: z.array(z.unknown()).default([]),
  decisions: z.array(z.unknown()).default([]),
  unresolvedQuestions: z.array(z.unknown()).default([]),
  constraints: z.array(z.unknown()).default([]),
});

/**
 * Reads structured evidence from a JSON file.
 *
 * This is how the demo produces findings without an API key, and how the evaluation corpus is built.
 * Its output is validated by exactly the same schemas as the MCP write tool, so the demo path cannot
 * drift from the real one.
 */
export class FixtureExtractor implements EvidenceExtractor {
  readonly id: string;

  constructor(private readonly fixturePath: string) {
    this.id = `fixture:${fixturePath.split('/').pop() ?? fixturePath}`;
  }

  extract(): Promise<ExtractedEvidenceBundle> {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.fixturePath, 'utf8'));
    } catch (cause) {
      throw new WctxError('INVALID_INPUT', `Could not read evidence fixture: ${this.fixturePath}`, {
        cause,
      });
    }

    const parsed = FixtureFileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new WctxError(
        'INVALID_INPUT',
        `Evidence fixture failed validation: ${this.fixturePath}`,
        {
          details: {
            issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
          },
        },
      );
    }

    const items = [
      ...parsed.data.findings.map((item) => withKind(item, 'finding')),
      ...parsed.data.decisions.map((item) => withKind(item, 'decision')),
      ...parsed.data.unresolvedQuestions.map((item) => withKind(item, 'unresolved_question')),
      ...parsed.data.constraints.map((item) => withKind(item, 'constraint')),
    ];

    return Promise.resolve({
      ...(parsed.data.summary === undefined ? {} : { summary: parsed.data.summary }),
      items,
      extractor: this.id,
      // Fixture evidence is authored deliberately, so it is trusted as written.
      needsReview: false,
    });
  }
}

function withKind(item: unknown, kind: EvidenceKind): EvidenceInput {
  const base = item !== null && typeof item === 'object' ? (item as Record<string, unknown>) : {};
  return EvidenceInput.parse({ ...base, kind: base.kind ?? kind });
}

/**
 * Accepts a `finalize_session`-shaped payload directly.
 *
 * This is the path an agent takes: it already knows what it found, so nothing needs to infer it.
 * Items arrive marked as needing review because they are model output, and
 * `wctx evidence review` is how they graduate to trusted context.
 */
export class ManualReviewExtractor implements EvidenceExtractor {
  readonly id = 'manual';

  constructor(private readonly payload: unknown) {}

  extract(): Promise<ExtractedEvidenceBundle> {
    const parsed = FinalizeSessionInput.parse(this.payload);
    const items = [
      ...parsed.findings.map((item) => withKind(item, 'finding')),
      ...parsed.decisions.map((item) => withKind(item, 'decision')),
      ...parsed.unresolvedQuestions.map((item) => withKind(item, 'unresolved_question')),
      ...parsed.constraints.map((item) => withKind(item, 'constraint')),
    ];
    return Promise.resolve({
      summary: parsed.summary,
      items,
      extractor: this.id,
      needsReview: true,
    });
  }
}

/**
 * Placeholder for optional LLM extraction.
 *
 * Not implemented, and not required: the requirements lists it as optional, and adding it would make the
 * core product depend on a key and an egress path for transcript text — the two things the
 * local-first promise rules out by default.
 *
 * What a real implementation needs, recorded so the shape of the work is clear:
 * - an explicit opt-in flag plus a warning that transcript text will leave the machine;
 * - a provider-agnostic client (Anthropic / OpenAI-compatible), configured by env var;
 * - chunking for long transcripts, since a finished session routinely exceeds a context window;
 * - output validated by `FinalizeSessionInput` — identical to the MCP write path, so a
 *   hallucinated field is rejected rather than stored;
 * - `needsReview: true` on everything it produces, without exception.
 */
export class OptionalLLMExtractor implements EvidenceExtractor {
  readonly id = 'llm';

  extract(): Promise<ExtractedEvidenceBundle> {
    throw new WctxError(
      'INVALID_INPUT',
      'The optional LLM extractor is not implemented in this prototype',
      {
        hint:
          'Use finalize_session from your agent (no API key needed), or --fixture for a scripted ' +
          'demo. See src/evidence/extract.ts for what an implementation would require.',
      },
    );
  }
}
