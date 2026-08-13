import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { canonicalizePath } from '../git/repository.js';
import { WctxError } from '../shared/errors.js';
import { classifyTool, deriveTitle, extractFilePath, truncate } from '../sessions/normalize.js';
import type { NormalizedEvent, NormalizedMessage, NormalizedSession } from '../sessions/schema.js';
import { toIso } from '../shared/time.js';
import type {
  AdapterAvailability,
  DiscoverOptions,
  DiscoveredSession,
  LoadOptions,
  SessionAdapter,
} from './adapter.js';

/**
 * Claude Code adapter.
 *
 * Reads `~/.claude/projects/<path-slug>/<sessionId>.jsonl` directly, which is the harness's own
 * session store (verified against Claude Code 2.1.231 — see docs/research/xirp.md §4). Useful on
 * its own, and it is also the fallback path when Xirp's CLI is unavailable but its underlying
 * harness transcripts are present.
 *
 * Record shapes observed in that store, all keyed by `type`:
 *   user                  — message.content is a string, or an array containing tool_result parts
 *   assistant             — message.content is an array of text / tool_use parts
 *   ai-title              — a generated session title
 *   attachment            — file attachments
 *   file-history-snapshot — editor snapshots
 *   mode / permission-mode / last-prompt — UI state
 *
 * Every record carries `cwd`, `gitBranch`, `sessionId`, `version`, and `timestamp`, which is where
 * repository attribution and branch provenance come from. Sidechain records (`isSidechain: true`)
 * are subagent traffic and are skipped: they would multiply the transcript without adding
 * user-visible findings.
 */

const ContentPartSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  input: z.unknown().optional(),
  content: z.unknown().optional(),
  tool_use_id: z.string().optional(),
  is_error: z.boolean().optional(),
});

const RecordSchema = z.object({
  type: z.string(),
  uuid: z.string().optional(),
  timestamp: z.string().optional(),
  sessionId: z.string().optional(),
  cwd: z.string().optional(),
  gitBranch: z.string().optional(),
  version: z.string().optional(),
  isSidechain: z.boolean().optional(),
  aiTitle: z.string().optional(),
  message: z
    .object({
      role: z.string().optional(),
      model: z.string().optional(),
      content: z.union([z.string(), z.array(ContentPartSchema)]).optional(),
    })
    .optional(),
  toolUseResult: z.unknown().optional(),
});

type ClaudeRecord = z.infer<typeof RecordSchema>;

const projectsRoot = (): string => join(homedir(), '.claude', 'projects');

/**
 * Claude Code encodes a project path as a directory name by replacing `/` with `-`. The mapping is
 * lossy: `workspace-evidence` and `workspace/evidence` produce the same slug, so the slug can never
 * be decoded back into a path.
 *
 * It is therefore only ever used as a cheap pre-filter, comparing both sides with every separator
 * removed — that comparison is immune to the ambiguity, at the cost of very rare false positives
 * which the authoritative `cwd` check below then rejects. Attribution always comes from the `cwd`
 * field inside the records, never from the directory name.
 */
function separatorInsensitive(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export class ClaudeCodeAdapter implements SessionAdapter {
  readonly id = 'claude-code' as const;
  readonly displayName = 'Claude Code';

  availability(): AdapterAvailability {
    const root = projectsRoot();
    if (!existsSync(root)) {
      return {
        available: false,
        detail: `no transcript store at ${root}`,
        hint: 'Claude Code has not run on this machine, or uses a different home.',
      };
    }
    const projects = readdirSync(root, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory(),
    );
    return {
      available: true,
      detail: `${projects.length} project(s) under ${root}`,
    };
  }

  canHandle(reference: string): boolean {
    return reference.includes(`${join('.claude', 'projects')}`) && /\.jsonl$/i.test(reference);
  }

  discover(options: DiscoverOptions = {}): DiscoveredSession[] {
    const root = projectsRoot();
    if (!existsSync(root)) return [];

    const scopePath = options.cwd === undefined ? undefined : canonicalizePath(options.cwd);
    const found: DiscoveredSession[] = [];

    for (const projectDir of readdirSync(root, { withFileTypes: true })) {
      if (!projectDir.isDirectory()) continue;

      // Cheap pre-filter on the lossy directory name; the authoritative check is the cwd below.
      if (scopePath !== undefined) {
        const slug = separatorInsensitive(projectDir.name);
        const scope = separatorInsensitive(scopePath);
        if (!slug.includes(scope) && !scope.includes(slug)) continue;
      }

      const projectPath = join(root, projectDir.name);
      for (const file of readdirSync(projectPath)) {
        if (!file.endsWith('.jsonl')) continue;
        const filePath = join(projectPath, file);
        const summary = peek(filePath);
        if (summary === undefined) continue;
        if (
          scopePath !== undefined &&
          summary.cwd !== undefined &&
          canonicalizePath(summary.cwd) !== scopePath &&
          !canonicalizePath(summary.cwd).startsWith(`${scopePath}/`)
        ) {
          continue;
        }

        const discovered: DiscoveredSession = {
          adapter: this.id,
          reference: filePath,
          externalId: summary.sessionId ?? basename(file, '.jsonl'),
          agent: 'claude-code',
        };
        if (summary.title !== undefined) discovered.title = summary.title;
        if (summary.cwd !== undefined) discovered.cwd = summary.cwd;
        if (summary.model !== undefined) discovered.model = summary.model;
        if (summary.startedAt !== undefined) discovered.startedAt = summary.startedAt;
        if (summary.endedAt !== undefined) discovered.endedAt = summary.endedAt;
        if (summary.messageCount !== undefined) discovered.messageCount = summary.messageCount;
        found.push(discovered);
      }
    }

    return found
      .toSorted((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))
      .slice(0, options.limit ?? 50);
  }

  load(reference: string, options: LoadOptions = {}): NormalizedSession {
    const path = canonicalizePath(reference);
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new WctxError('NOT_FOUND', `Claude Code transcript not found: ${reference}`);
    }

    const records = readRecords(path);
    if (records.length === 0) {
      throw new WctxError('INVALID_INPUT', `No parseable records in ${basename(reference)}`);
    }

    const messages: NormalizedMessage[] = [];
    const events: NormalizedEvent[] = [];
    // tool_use id → tool name, so a later tool_result can be attributed to the right tool.
    const toolNames = new Map<string, string>();
    const toolPaths = new Map<string, string>();

    let title: string | undefined;
    let cwd: string | undefined;
    let branch: string | undefined;
    let model: string | undefined;
    let sessionId: string | undefined;
    let version: string | undefined;
    let firstTimestamp: string | undefined;
    let lastTimestamp: string | undefined;
    let skippedSidechain = 0;

    for (const record of records) {
      sessionId ??= record.sessionId;
      cwd ??= record.cwd;
      branch ??= record.gitBranch;
      version ??= record.version;
      if (record.type === 'ai-title' && record.aiTitle !== undefined) title ??= record.aiTitle;

      const timestamp = toIso(record.timestamp);
      if (timestamp !== undefined) {
        firstTimestamp ??= timestamp;
        lastTimestamp = timestamp;
      }

      if (record.isSidechain === true) {
        skippedSidechain += 1;
        continue;
      }
      if (record.type !== 'user' && record.type !== 'assistant') continue;

      const content = record.message?.content;
      model ??= record.message?.model;
      const baseId = record.uuid ?? `${record.type}-${messages.length + 1}`;
      const repositoryPath = options.repositoryPath ?? record.cwd;

      if (typeof content === 'string') {
        if (content.trim() !== '') {
          messages.push({
            id: baseId,
            role: record.type === 'user' ? 'user' : 'assistant',
            text: content,
            ...(timestamp === undefined ? {} : { timestamp }),
          });
        }
        continue;
      }
      if (!Array.isArray(content)) continue;

      for (const [index, part] of content.entries()) {
        const partId = part.id ?? part.tool_use_id ?? `${baseId}-${index}`;

        if (part.type === 'text' && part.text !== undefined && part.text.trim() !== '') {
          messages.push({
            id: partId,
            role: record.type === 'user' ? 'user' : 'assistant',
            text: part.text,
            ...(timestamp === undefined ? {} : { timestamp }),
          });
          continue;
        }

        if (part.type === 'tool_use' && part.name !== undefined) {
          toolNames.set(partId, part.name);
          const filePath = extractFilePath(part.input);
          if (filePath !== undefined) toolPaths.set(partId, filePath);

          messages.push({
            id: partId,
            role: 'assistant',
            toolName: part.name,
            toolInput: part.input,
            ...(timestamp === undefined ? {} : { timestamp }),
          });

          const event: NormalizedEvent = { type: classifyTool(part.name), toolName: part.name };
          if (timestamp !== undefined) event.timestamp = timestamp;
          if (filePath !== undefined) event.filePath = filePath;
          if (repositoryPath !== undefined) event.repositoryPath = repositoryPath;
          const detail = commandOrQuery(part.input);
          if (detail !== undefined) event.detail = detail;
          events.push(event);
          continue;
        }

        if (part.type === 'tool_result') {
          const toolUseId = part.tool_use_id ?? partId;
          const toolName = toolNames.get(toolUseId);
          const message: NormalizedMessage = {
            id: `${toolUseId}-result`,
            role: 'tool',
            ...(timestamp === undefined ? {} : { timestamp }),
            ...(toolName === undefined ? {} : { toolName }),
          };
          if (part.content !== undefined) message.toolOutput = part.content;
          if (part.is_error === true) message.isError = true;
          messages.push(message);

          if (part.is_error === true) {
            const errorEvent: NormalizedEvent = {
              type: 'error',
              detail: truncate(stringify(part.content) ?? 'tool call failed', 300),
              ...(toolName === undefined ? {} : { toolName }),
            };
            if (timestamp !== undefined) errorEvent.timestamp = timestamp;
            const failedPath = toolPaths.get(toolUseId);
            if (failedPath !== undefined) errorEvent.filePath = failedPath;
            if (repositoryPath !== undefined) errorEvent.repositoryPath = repositoryPath;
            events.push(errorEvent);
          }
        }
      }
    }

    if (messages.length === 0) {
      throw new WctxError(
        'INVALID_INPUT',
        `No user or assistant messages in ${basename(reference)}`,
      );
    }

    const session: NormalizedSession = {
      source: 'claude-code',
      title: deriveTitle(title, messages, basename(reference, '.jsonl')),
      messages,
      events,
      metadata: {
        claudeCodeVersion: version ?? null,
        skippedSidechainRecords: skippedSidechain,
        recordCount: records.length,
      },
      sourcePath: path,
      agent: 'claude-code',
    };

    const externalId = sessionId ?? basename(path, '.jsonl');
    session.externalId = externalId;
    if (cwd !== undefined) session.cwd = cwd;
    const repositoryPath = options.repositoryPath ?? cwd;
    if (repositoryPath !== undefined) session.repositoryPath = repositoryPath;
    if (branch !== undefined) session.branch = branch;
    if (model !== undefined) session.model = model;
    if (firstTimestamp !== undefined) session.startedAt = firstTimestamp;
    if (lastTimestamp !== undefined) session.endedAt = lastTimestamp;

    return session;
  }
}

function stringify(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function commandOrQuery(input: unknown): string | undefined {
  if (input === null || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ['command', 'pattern', 'query', 'description']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return truncate(value, 300);
  }
  return undefined;
}

function readRecords(path: string): ClaudeRecord[] {
  const records: ClaudeRecord[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || !trimmed.startsWith('{')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const record = RecordSchema.safeParse(parsed);
    if (record.success) records.push(record.data);
  }
  return records;
}

interface Peeked {
  sessionId?: string;
  title?: string;
  cwd?: string;
  model?: string;
  startedAt?: string;
  endedAt?: string;
  messageCount?: number;
}

/**
 * Reads a transcript's metadata without normalizing it.
 *
 * Discovery must stay cheap: a developer can accumulate hundreds of megabytes of transcripts, and
 * `wctx sessions discover` should not parse all of them. This walks the file once, keeping only
 * scalar metadata.
 */
function peek(path: string): Peeked | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }

  const result: Peeked = {};
  let messageCount = 0;

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || !trimmed.startsWith('{')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const record = RecordSchema.safeParse(parsed);
    if (!record.success) continue;
    const data = record.data;

    result.sessionId ??= data.sessionId;
    result.cwd ??= data.cwd;
    result.model ??= data.message?.model;
    if (data.type === 'ai-title' && data.aiTitle !== undefined) result.title ??= data.aiTitle;

    const timestamp = toIso(data.timestamp);
    if (timestamp !== undefined) {
      result.startedAt ??= timestamp;
      result.endedAt = timestamp;
    }

    if ((data.type === 'user' || data.type === 'assistant') && data.isSidechain !== true) {
      messageCount += 1;
      if (
        result.title === undefined &&
        data.type === 'user' &&
        typeof data.message?.content === 'string'
      ) {
        result.title = truncate(data.message.content, 100);
      }
    }
  }

  if (messageCount === 0) return undefined;
  result.messageCount = messageCount;
  return result;
}
