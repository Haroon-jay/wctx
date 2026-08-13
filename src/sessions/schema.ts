import { z } from 'zod';

/**
 * The normalized session shape every adapter must produce.
 *
 * Adapters are the only place that knows about a vendor format. Everything downstream — event
 * extraction, repository attribution, evidence, search — sees this shape and nothing else. That
 * boundary is what makes a new agent format a ~150-line file rather than a cross-cutting change.
 *
 * Validation is deliberately strict on structure and lenient on content: a transcript is
 * third-party data, so a session with one malformed message should lose that message, not fail
 * the whole import. `parseMessagesLeniently` implements that.
 */

export const SESSION_SOURCES = ['xirp', 'claude-code', 'codex', 'generic-jsonl', 'manual'] as const;
export const SessionSourceSchema = z.enum(SESSION_SOURCES);
export type SessionSource = z.infer<typeof SessionSourceSchema>;

export const MESSAGE_ROLES = ['user', 'assistant', 'system', 'tool'] as const;
export const MessageRoleSchema = z.enum(MESSAGE_ROLES);

export const NormalizedMessageSchema = z.object({
  id: z.string().min(1),
  timestamp: z.string().optional(),
  role: MessageRoleSchema,
  text: z.string().optional(),
  toolName: z.string().optional(),
  toolInput: z.unknown().optional(),
  toolOutput: z.unknown().optional(),
  /** True when the tool call failed; used for deterministic error extraction. */
  isError: z.boolean().optional(),
});
export type NormalizedMessage = z.infer<typeof NormalizedMessageSchema>;

export const EVENT_TYPES = [
  'file_read',
  'file_write',
  'file_edit',
  'command',
  'search',
  'error',
  'decision',
  'discovery',
  'other',
] as const;
export const EventTypeSchema = z.enum(EVENT_TYPES);
export type EventType = z.infer<typeof EventTypeSchema>;

export const NormalizedEventSchema = z.object({
  type: EventTypeSchema,
  timestamp: z.string().optional(),
  /** Absolute path of the repository this event happened in, when known. */
  repositoryPath: z.string().optional(),
  filePath: z.string().optional(),
  symbol: z.string().optional(),
  toolName: z.string().optional(),
  /** Short human-readable detail, e.g. the command that ran. */
  detail: z.string().optional(),
  payload: z.unknown().optional(),
});
export type NormalizedEvent = z.infer<typeof NormalizedEventSchema>;

export const NormalizedSessionSchema = z.object({
  externalId: z.string().min(1).optional(),
  source: SessionSourceSchema,
  title: z.string().min(1).max(300),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  cwd: z.string().optional(),
  repositoryPath: z.string().optional(),
  agent: z.string().optional(),
  model: z.string().optional(),
  branch: z.string().optional(),
  startCommit: z.string().optional(),
  endCommit: z.string().optional(),
  summary: z.string().optional(),
  messages: z.array(NormalizedMessageSchema),
  events: z.array(NormalizedEventSchema),
  metadata: z.record(z.string(), z.unknown()).default({}),
  /** Path to the source transcript on disk, if it came from a file. */
  sourcePath: z.string().optional(),
});
export type NormalizedSession = z.infer<typeof NormalizedSessionSchema>;

export interface LenientParseResult<T> {
  items: T[];
  /** Human-readable reasons for each rejected item, capped by the caller. */
  rejected: string[];
}

/**
 * Parses an array of unknown values, dropping the invalid ones instead of failing.
 *
 * Transcripts are untrusted input written by tools we do not control. One unexpected record should
 * cost that record, not the entire session — but the count and reasons are reported so the import
 * can warn rather than silently lose data.
 */
export function parseLeniently<T>(
  schema: z.ZodType<T>,
  values: unknown[],
  label: string,
): LenientParseResult<T> {
  const items: T[] = [];
  const rejected: string[] = [];
  for (const [index, value] of values.entries()) {
    const parsed = schema.safeParse(value);
    if (parsed.success) {
      items.push(parsed.data);
    } else {
      const issue = parsed.error.issues[0];
      rejected.push(
        `${label}[${index}]: ${issue === undefined ? 'invalid' : `${issue.path.join('.')} ${issue.message}`}`,
      );
    }
  }
  return { items, rejected };
}
