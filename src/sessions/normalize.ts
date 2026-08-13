import { isAbsolute } from 'node:path';
import type { NormalizedEvent, NormalizedMessage, NormalizedSession } from './schema.js';

/**
 * Deterministic, LLM-free extraction.
 *
 * Everything here is derivable from the transcript by inspection: which files were read, which
 * were written, what commands ran, what errored. The requirements calls this mandatory and the structured
 * (finding/decision) extraction optional, and that split is deliberate — this layer is the part
 * that is always correct, and it is what gives even an un-finalized session useful provenance.
 */

/**
 * Tool-name → event-type mapping across the agents we have seen.
 *
 * Matching is on a lowercased, non-alphanumeric-stripped form so `str_replace_editor`,
 * `strReplaceEditor`, and `str-replace-editor` all land in the same bucket.
 */
const TOOL_EVENT_TYPES: Array<{ match: RegExp; type: NormalizedEvent['type'] }> = [
  { match: /^(read|readfile|viewfile|view|cat|opendocument|notebookread)$/, type: 'file_read' },
  { match: /^(write|writefile|createfile|create|newfile|notebookedit)$/, type: 'file_write' },
  {
    match:
      /^(edit|multiedit|editfile|strreplace|strreplaceeditor|applypatch|patch|update|updatefile)$/,
    type: 'file_edit',
  },
  { match: /^(bash|shell|run|runcommand|exec|execute|terminal|powershell|zsh)$/, type: 'command' },
  {
    match: /^(grep|glob|search|ripgrep|find|codebasesearch|websearch|searchfiles)$/,
    type: 'search',
  },
];

const normalizeToolName = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

export function classifyTool(toolName: string | undefined): NormalizedEvent['type'] {
  if (toolName === undefined || toolName === '') return 'other';
  const key = normalizeToolName(toolName);
  for (const { match, type } of TOOL_EVENT_TYPES) {
    if (match.test(key)) return type;
  }
  return 'other';
}

/** Keys that carry a file path across the tool schemas we have seen. */
const PATH_KEYS = [
  'file_path',
  'filePath',
  'path',
  'notebook_path',
  'notebookPath',
  'absolute_path',
  'absolutePath',
  'target_file',
  'targetFile',
  'filename',
  'fileName',
];

const COMMAND_KEYS = ['command', 'cmd', 'script', 'commandLine'];
const QUERY_KEYS = ['pattern', 'query', 'regex', 'search', 'q'];

function readString(input: unknown, keys: string[]): string | undefined {
  if (input === null || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

export const extractFilePath = (input: unknown): string | undefined => readString(input, PATH_KEYS);

/**
 * Derives events from messages.
 *
 * Adapters may supply their own events (the Claude Code adapter reads richer records than the
 * message list exposes); this fills in whatever the adapter did not provide, so every source gets
 * at least tool-derived events.
 */
export function deriveEvents(
  messages: NormalizedMessage[],
  defaultRepositoryPath?: string,
): NormalizedEvent[] {
  const events: NormalizedEvent[] = [];

  for (const message of messages) {
    if (message.toolName === undefined) {
      continue;
    }

    // A tool call and its result both carry the tool name. Only the call describes an action;
    // counting the result as well would double every file read and command in the activity
    // summary. Results are still inspected below for their error flag.
    if (message.role === 'tool') {
      if (message.isError === true) {
        const failure: NormalizedEvent = {
          type: 'error',
          toolName: message.toolName,
          detail: truncate(stringifyOutput(message.toolOutput) ?? 'tool call failed', 300),
        };
        if (message.timestamp !== undefined) failure.timestamp = message.timestamp;
        const failedPath = extractFilePath(message.toolInput);
        if (failedPath !== undefined) failure.filePath = failedPath;
        if (defaultRepositoryPath !== undefined) failure.repositoryPath = defaultRepositoryPath;
        events.push(failure);
      }
      continue;
    }

    const type = classifyTool(message.toolName);
    const filePath = extractFilePath(message.toolInput);
    const event: NormalizedEvent = { type, toolName: message.toolName };
    if (message.timestamp !== undefined) event.timestamp = message.timestamp;
    if (filePath !== undefined) event.filePath = filePath;
    if (defaultRepositoryPath !== undefined) event.repositoryPath = defaultRepositoryPath;

    if (type === 'command') {
      const command = readString(message.toolInput, COMMAND_KEYS);
      if (command !== undefined) event.detail = truncate(command, 300);
    } else if (type === 'search') {
      const query = readString(message.toolInput, QUERY_KEYS);
      if (query !== undefined) event.detail = truncate(query, 200);
    }

    events.push(event);

    // A failed tool call is recorded as an additional error event, so "what went wrong in this
    // session" is answerable without reading the transcript.
    if (message.isError === true) {
      const errorEvent: NormalizedEvent = {
        type: 'error',
        toolName: message.toolName,
        detail: truncate(stringifyOutput(message.toolOutput) ?? 'tool call failed', 300),
      };
      if (message.timestamp !== undefined) errorEvent.timestamp = message.timestamp;
      if (filePath !== undefined) errorEvent.filePath = filePath;
      if (defaultRepositoryPath !== undefined) errorEvent.repositoryPath = defaultRepositoryPath;
      events.push(errorEvent);
    }
  }

  return events;
}

function stringifyOutput(output: unknown): string | undefined {
  if (output === undefined || output === null) return undefined;
  if (typeof output === 'string') return output;
  try {
    return JSON.stringify(output);
  } catch {
    return undefined;
  }
}

export function truncate(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= maxChars ? collapsed : `${collapsed.slice(0, maxChars - 1)}…`;
}

/**
 * Picks a session title.
 *
 * Preference order: an explicit title from the source, then the first user message (that is what
 * the session was *for*), then a generic label. Titles are indexed for search, so a good default
 * matters more than it looks.
 */
export function deriveTitle(
  explicit: string | undefined,
  messages: NormalizedMessage[],
  fallback: string,
): string {
  if (explicit !== undefined && explicit.trim() !== '') return truncate(explicit, 200);
  const firstUser = messages.find(
    (message) =>
      message.role === 'user' && message.text !== undefined && message.text.trim() !== '',
  );
  if (firstUser?.text !== undefined) return truncate(firstUser.text, 120);
  return fallback;
}

export interface SessionActivity {
  filesRead: string[];
  filesWritten: string[];
  filesEdited: string[];
  commands: string[];
  searches: string[];
  errors: number;
  /** Every distinct file path the session touched, in first-seen order. */
  allPaths: string[];
}

/** Aggregates events into the activity summary shown by `wctx sessions show`. */
export function summarizeActivity(events: NormalizedEvent[]): SessionActivity {
  const read = new Set<string>();
  const written = new Set<string>();
  const edited = new Set<string>();
  const commands: string[] = [];
  const searches: string[] = [];
  const allPaths: string[] = [];
  let errors = 0;

  for (const event of events) {
    if (event.filePath !== undefined && !allPaths.includes(event.filePath)) {
      allPaths.push(event.filePath);
    }
    switch (event.type) {
      case 'file_read':
        if (event.filePath !== undefined) read.add(event.filePath);
        break;
      case 'file_write':
        if (event.filePath !== undefined) written.add(event.filePath);
        break;
      case 'file_edit':
        if (event.filePath !== undefined) edited.add(event.filePath);
        break;
      case 'command':
        if (event.detail !== undefined) commands.push(event.detail);
        break;
      case 'search':
        if (event.detail !== undefined) searches.push(event.detail);
        break;
      case 'error':
        errors += 1;
        break;
      default:
        break;
    }
  }

  return {
    filesRead: [...read],
    filesWritten: [...written],
    filesEdited: [...edited],
    commands,
    searches,
    errors,
    allPaths,
  };
}

/**
 * Resolves an event's file path to an absolute path.
 *
 * Agents log both absolute and repository-relative paths, sometimes in the same session. Relative
 * paths are joined to the event's repository path, or to the session cwd as a fallback.
 */
export function absolutePathFor(
  filePath: string,
  event: { repositoryPath?: string },
  session: { cwd?: string; repositoryPath?: string },
): string | undefined {
  if (isAbsolute(filePath)) return filePath;
  const base = event.repositoryPath ?? session.repositoryPath ?? session.cwd;
  if (base === undefined) return undefined;
  return `${base.replace(/\/+$/, '')}/${filePath.replace(/^\.\//, '')}`;
}

/** Text used for content-hash deduplication: stable across re-imports of the same transcript. */
export function fingerprintSource(session: NormalizedSession): string {
  return JSON.stringify({
    source: session.source,
    externalId: session.externalId ?? null,
    messages: session.messages.map((message) => [
      message.role,
      message.toolName ?? '',
      message.text ?? '',
    ]),
  });
}
