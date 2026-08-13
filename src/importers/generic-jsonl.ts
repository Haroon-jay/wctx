import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import { canonicalizePath } from '../git/repository.js';
import { WctxError } from '../shared/errors.js';
import { deriveEvents, deriveTitle } from '../sessions/normalize.js';
import {
  NormalizedEventSchema,
  parseLeniently,
  type NormalizedEvent,
  type NormalizedMessage,
  type NormalizedSession,
} from '../sessions/schema.js';
import { toIso } from '../shared/time.js';
import type {
  AdapterAvailability,
  DiscoveredSession,
  LoadOptions,
  SessionAdapter,
} from './adapter.js';

/**
 * Generic JSONL adapter — the documented, always-available import path.
 *
 * This exists so that Workspace Evidence is never blocked on a vendor format. Any agent that can
 * emit one JSON object per line, or a single JSON document with a `messages` array, can be
 * imported. It is also the format the fixtures and the demo use, which means the demo exercises a
 * real code path rather than a special case.
 *
 * Accepted shapes, in order of preference:
 *
 * 1. A header line with session metadata, followed by message lines:
 *      {"type":"session","id":"...","title":"...","cwd":"/path","agent":"claude","model":"..."}
 *      {"role":"user","text":"..."}
 *      {"role":"assistant","toolName":"Read","toolInput":{"file_path":"..."}}
 * 2. Bare message lines with no header (metadata is then derived from the filename).
 * 3. A single JSON object: {"session": {...}, "messages": [...], "events": [...]}
 *
 * Field names are matched leniently (`text`/`content`, `toolName`/`tool_name`/`tool`,
 * `timestamp`/`ts`/`time`) because "generic" is only useful if it tolerates near-misses.
 */

const HeaderSchema = z.object({
  type: z.literal('session').optional(),
  id: z.string().optional(),
  sessionId: z.string().optional(),
  session_id: z.string().optional(),
  externalId: z.string().optional(),
  title: z.string().optional(),
  summary: z.string().optional(),
  cwd: z.string().optional(),
  repositoryPath: z.string().optional(),
  repository_path: z.string().optional(),
  agent: z.string().optional(),
  model: z.string().optional(),
  branch: z.string().optional(),
  startCommit: z.string().optional(),
  start_commit: z.string().optional(),
  endCommit: z.string().optional(),
  end_commit: z.string().optional(),
  startedAt: z.string().optional(),
  started_at: z.string().optional(),
  endedAt: z.string().optional(),
  ended_at: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const MessageLineSchema = z.object({
  id: z.string().optional(),
  uuid: z.string().optional(),
  // role/type are accepted as unknown and coerced: a wrongly-typed role is a content problem, and
  // dropping an otherwise readable message over it loses the part that mattered.
  role: z.unknown().optional(),
  type: z.unknown().optional(),
  text: z.string().optional(),
  content: z.unknown().optional(),
  message: z.unknown().optional(),
  toolName: z.string().optional(),
  tool_name: z.string().optional(),
  tool: z.string().optional(),
  name: z.string().optional(),
  toolInput: z.unknown().optional(),
  tool_input: z.unknown().optional(),
  input: z.unknown().optional(),
  toolOutput: z.unknown().optional(),
  tool_output: z.unknown().optional(),
  output: z.unknown().optional(),
  result: z.unknown().optional(),
  isError: z.boolean().optional(),
  is_error: z.boolean().optional(),
  timestamp: z.string().optional(),
  ts: z.string().optional(),
  time: z.string().optional(),
});

const DocumentSchema = z.object({
  session: HeaderSchema.optional(),
  messages: z.array(z.unknown()).optional(),
  events: z.array(z.unknown()).optional(),
});

type Header = z.infer<typeof HeaderSchema>;

const ROLES = new Set(['user', 'assistant', 'system', 'tool']);

function normalizeRole(raw: unknown): NormalizedMessage['role'] {
  const value = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (ROLES.has(value)) return value as NormalizedMessage['role'];
  if (value === 'human') return 'user';
  if (value === 'ai' || value === 'model' || value === 'bot') return 'assistant';
  if (value.includes('tool') || value === 'function') return 'tool';
  return 'assistant';
}

/** Flattens the several ways agents represent message text. */
function extractText(line: z.infer<typeof MessageLineSchema>): string | undefined {
  if (typeof line.text === 'string' && line.text.trim() !== '') return line.text;

  const candidates: unknown[] = [line.content, line.message];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
    if (Array.isArray(candidate)) {
      const parts = candidate
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part !== null && typeof part === 'object') {
            const record = part as Record<string, unknown>;
            if (typeof record.text === 'string') return record.text;
          }
          return '';
        })
        .filter((part) => part !== '');
      if (parts.length > 0) return parts.join('\n');
    }
    if (candidate !== null && typeof candidate === 'object') {
      const record = candidate as Record<string, unknown>;
      if (typeof record.content === 'string') return record.content;
      if (Array.isArray(record.content)) {
        const nested = record.content
          .map((part) =>
            part !== null &&
            typeof part === 'object' &&
            typeof (part as Record<string, unknown>).text === 'string'
              ? ((part as Record<string, unknown>).text as string)
              : '',
          )
          .filter((part) => part !== '');
        if (nested.length > 0) return nested.join('\n');
      }
    }
  }
  return undefined;
}

const first = <T>(...values: Array<T | undefined>): T | undefined =>
  values.find((value) => value !== undefined);

function toMessage(line: z.infer<typeof MessageLineSchema>, index: number): NormalizedMessage {
  const toolName = first(line.toolName, line.tool_name, line.tool);
  // `name` is only a tool name when the record actually carries tool input.
  const inputCandidate = first(line.toolInput, line.tool_input, line.input);
  const resolvedToolName =
    toolName ??
    (inputCandidate !== undefined && typeof line.name === 'string' ? line.name : undefined);

  const message: NormalizedMessage = {
    id: first(line.id, line.uuid) ?? `msg-${index + 1}`,
    role: normalizeRole(line.role ?? line.type),
  };

  const timestamp = toIso(first(line.timestamp, line.ts, line.time));
  if (timestamp !== undefined) message.timestamp = timestamp;

  const text = extractText(line);
  if (text !== undefined) message.text = text;

  if (resolvedToolName !== undefined) {
    message.toolName = resolvedToolName;
    if (inputCandidate !== undefined) message.toolInput = inputCandidate;
    const output = first(line.toolOutput, line.tool_output, line.output, line.result);
    if (output !== undefined) message.toolOutput = output;
  }

  const isError = first(line.isError, line.is_error);
  if (isError !== undefined) message.isError = isError;

  return message;
}

function looksLikeHeader(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.type === 'session') return true;
  // A first line with session-level fields and no message-level fields is a header.
  const hasSessionFields = ['cwd', 'agent', 'model', 'title', 'branch'].some(
    (key) => typeof record[key] === 'string',
  );
  const hasMessageFields = ['role', 'text', 'content', 'message', 'toolName', 'tool_name'].some(
    (key) => record[key] !== undefined,
  );
  return hasSessionFields && !hasMessageFields;
}

export class GenericJsonlAdapter implements SessionAdapter {
  readonly id = 'generic-jsonl' as const;
  readonly displayName = 'Generic JSONL';

  availability(): AdapterAvailability {
    return {
      available: true,
      detail: 'always available (import any .jsonl or .json transcript)',
    };
  }

  /**
   * Nothing to discover: this adapter imports files the user names explicitly. Returning an empty
   * list keeps `wctx sessions discover` uniform across adapters.
   */
  discover(): DiscoveredSession[] {
    return [];
  }

  canHandle(reference: string): boolean {
    return /\.(jsonl|ndjson|json)$/i.test(reference) && existsSync(reference);
  }

  load(reference: string, options: LoadOptions = {}): NormalizedSession {
    const path = canonicalizePath(reference);
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new WctxError('NOT_FOUND', `Transcript file not found: ${reference}`);
    }

    const raw = readFileSync(path, 'utf8');
    if (raw.trim() === '') {
      throw new WctxError('INVALID_INPUT', `Transcript file is empty: ${reference}`);
    }

    const { header, messageLines, eventValues } = parseDocument(raw, reference);

    const parsedMessages = parseLeniently(MessageLineSchema, messageLines, 'message');
    const messages = parsedMessages.items.map(toMessage);
    if (messages.length === 0) {
      throw new WctxError('INVALID_INPUT', `No valid messages found in ${basename(reference)}`, {
        hint:
          'Expected one JSON object per line with a role and text, or a JSON document with a ' +
          '"messages" array.',
        ...(parsedMessages.rejected.length > 0
          ? { details: { rejected: parsedMessages.rejected.slice(0, 5) } }
          : {}),
      });
    }

    const repositoryPath = first(
      options.repositoryPath,
      header.repositoryPath,
      header.repository_path,
      header.cwd,
    );

    const parsedEvents = parseLeniently(NormalizedEventSchema, eventValues, 'event');
    const events: NormalizedEvent[] =
      parsedEvents.items.length > 0 ? parsedEvents.items : deriveEvents(messages, repositoryPath);

    const session: NormalizedSession = {
      source: 'generic-jsonl',
      title: deriveTitle(header.title, messages, basename(reference)),
      messages,
      events,
      metadata: {
        ...header.metadata,
        rejectedRecords: [...parsedMessages.rejected, ...parsedEvents.rejected].slice(0, 20),
      },
      sourcePath: path,
    };

    const externalId = first(header.externalId, header.id, header.sessionId, header.session_id);
    if (externalId !== undefined) session.externalId = externalId;
    if (header.summary !== undefined) session.summary = header.summary;
    if (header.cwd !== undefined) session.cwd = header.cwd;
    if (repositoryPath !== undefined) session.repositoryPath = repositoryPath;
    if (header.agent !== undefined) session.agent = header.agent;
    if (header.model !== undefined) session.model = header.model;
    if (header.branch !== undefined) session.branch = header.branch;

    const startCommit = first(header.startCommit, header.start_commit);
    if (startCommit !== undefined) session.startCommit = startCommit;
    const endCommit = first(header.endCommit, header.end_commit);
    if (endCommit !== undefined) session.endCommit = endCommit;

    // Fall back to the first and last message timestamps, which are usually present even when the
    // header is not.
    const startedAt =
      toIso(first(header.startedAt, header.started_at)) ??
      messages.find((message) => message.timestamp !== undefined)?.timestamp;
    if (startedAt !== undefined) session.startedAt = startedAt;
    const endedAt =
      toIso(first(header.endedAt, header.ended_at)) ??
      messages.toReversed().find((message) => message.timestamp !== undefined)?.timestamp;
    if (endedAt !== undefined) session.endedAt = endedAt;

    return session;
  }
}

interface ParsedDocument {
  header: Header;
  messageLines: unknown[];
  eventValues: unknown[];
}

function parseDocument(raw: string, reference: string): ParsedDocument {
  const trimmed = raw.trim();

  // Single JSON document form.
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && !trimmed.includes('}\n{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = undefined;
    }
    const document = parsed === undefined ? undefined : DocumentSchema.safeParse(parsed);
    if (document?.success === true && document.data.messages !== undefined) {
      return {
        header: HeaderSchema.parse(document.data.session ?? {}),
        messageLines: document.data.messages,
        eventValues: document.data.events ?? [],
      };
    }
  }

  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

  const values: unknown[] = [];
  let malformed = 0;
  for (const line of lines) {
    try {
      values.push(JSON.parse(line));
    } catch {
      malformed += 1;
    }
  }

  if (values.length === 0) {
    throw new WctxError('INVALID_INPUT', `No parseable JSON found in ${basename(reference)}`, {
      hint: 'Expected JSON Lines: one JSON object per line.',
      details: { malformedLines: malformed },
    });
  }

  const [candidate, ...rest] = values;
  if (looksLikeHeader(candidate)) {
    const header = HeaderSchema.safeParse(candidate);
    return {
      header: header.success ? header.data : {},
      messageLines: rest,
      eventValues: [],
    };
  }

  return { header: {}, messageLines: values, eventValues: [] };
}
