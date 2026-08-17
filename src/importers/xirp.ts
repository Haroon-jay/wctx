import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { canonicalizePath } from '../git/repository.js';
import { WctxError } from '../shared/errors.js';
import { classifyTool, deriveTitle, extractFilePath, truncate } from '../sessions/normalize.js';
import type { NormalizedEvent, NormalizedMessage, NormalizedSession } from '../sessions/schema.js';
import { toIso } from '../shared/time.js';
import { logger } from '../shared/logger.js';
import { ClaudeCodeAdapter } from './claude-code.js';
import {
  AdapterSchemaMismatch,
  type AdapterAvailability,
  type DiscoverOptions,
  type DiscoveredSession,
  type LoadOptions,
  type SessionAdapter,
} from './adapter.js';

/**
 * Xirp adapter.
 *
 * This is a real adapter, not a stub. Xirp publishes the absolute path of its orchestrator CLI to
 * every session process as `CHIRP_SQUAB_PATH`, and that CLI exposes two read-only, versioned,
 * explicitly harness-agnostic commands:
 *
 *   node "$CHIRP_SQUAB_PATH" --session-history      → squab.session-history/v2
 *   node "$CHIRP_SQUAB_PATH" session-parse <id>     → squab.session-parsed/v1
 *
 * Verified against Xirp 0.12.1 with the `claude` harness; see docs/research/xirp.md for the full
 * CONFIRMED / LIKELY / UNKNOWN breakdown.
 *
 * Three rules this adapter follows deliberately:
 *
 * 1. **Read-only.** Only reporting subcommands are invoked. Nothing Xirp owns is written, and the
 *    Xirp PGlite database is never touched — it is held open by a live postmaster and is an
 *    internal schema.
 * 2. **Pinned schemas.** The `schema` field of each response is checked. A future
 *    `squab.session-parsed/v2` raises AdapterSchemaMismatch instead of being silently
 *    mis-parsed, because quietly wrong provenance is worse than a clear failure.
 * 3. **Xirp does not own the transcript.** The harness does. `--session-history` reports
 *    `currentPath`, the underlying harness transcript, and when that is a Claude Code file the
 *    Claude Code adapter parses it — richer records (tool results, errors, branch) than the
 *    ParsedSession message list exposes. `session-parse` is the fallback.
 */

const HISTORY_SCHEMA = 'squab.session-history/v2';
const MANIFEST_SCHEMA = 'squab.session-manifest/v2';
const PARSED_SCHEMA = 'squab.session-parsed/v1';

const ManifestSchema = z.object({
  schema: z.string().optional(),
  sessionId: z.string(),
  currentAgent: z.string().optional(),
  currentPath: z.string().optional(),
  historyLength: z.number().optional(),
  createdAt: z.string().optional(),
  cwd: z.string().optional(),
  /** Present on the single-manifest form: one entry per harness leg. */
  history: z
    .array(
      z.object({
        agent: z.string().optional(),
        path: z.string().optional(),
        spawnedAt: z.string().optional(),
      }),
    )
    .optional(),
});

/**
 * `--session-history` returns two different shapes under the same schema string, distinguished by
 * `kind`:
 *
 *   kind: "list"     → { manifests: [ … ] }   (no id argument)
 *   kind: "manifest" → { manifest: { … } }    (with an id argument)
 *
 * Both are accepted. Getting this wrong is not hypothetical: an earlier version handled only the list
 * form, and because `manifests` defaulted to an empty array the single-manifest payload *passed*
 * validation while yielding no manifest at all. The adapter then fell back to the ParsedSession path,
 * which carries no working directory — so importing a real session produced no repository, no branch,
 * and no commit. Validation has to reject a shape it does not understand rather than quietly return
 * nothing.
 */
const HistorySchema = z
  .object({
    schema: z.string(),
    kind: z.string().optional(),
    cwd: z.string().optional(),
    count: z.number().optional(),
    manifests: z.array(ManifestSchema).optional(),
    manifest: ManifestSchema.optional(),
  })
  .refine((value) => value.manifests !== undefined || value.manifest !== undefined, {
    message: 'session-history payload contains neither "manifests" nor "manifest"',
  });

/** Normalizes either payload shape into a list of manifests. */
function manifestsOf(
  payload: z.infer<typeof HistorySchema>,
): Array<z.infer<typeof ManifestSchema>> {
  if (payload.manifest !== undefined) return [payload.manifest];
  return payload.manifests ?? [];
}

const ParsedMessageSchema = z.object({
  id: z.string().optional(),
  ts: z.string().optional(),
  role: z.string().optional(),
  type: z.string().optional(),
  text: z.string().optional(),
  raw: z.unknown().optional(),
  model: z.string().optional(),
});

const ParsedSessionSchema = z.object({
  schema: z.string(),
  sessionId: z.string().optional(),
  agent: z.string().optional(),
  model: z.string().nullable().optional(),
  nativeName: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  lastUserMessage: z
    .object({ text: z.string().optional(), ts: z.string().optional() })
    .nullable()
    .optional(),
  messageCount: z.number().optional(),
  messages: z.array(ParsedMessageSchema).default([]),
});

/** `raw` on a tool_use message carries the original harness record. */
const RawToolUseSchema = z.object({
  name: z.string().optional(),
  input: z.unknown().optional(),
  cwd: z.string().optional(),
  gitBranch: z.string().optional(),
});

export interface XirpAdapterOptions {
  /** Overrides $CHIRP_SQUAB_PATH; also settable as config.xirp.squabPath. */
  squabPath?: string;
}

export class XirpAdapter implements SessionAdapter {
  readonly id = 'xirp' as const;
  readonly displayName = 'Xirp';

  private readonly configuredPath: string | undefined;

  constructor(options: XirpAdapterOptions = {}) {
    this.configuredPath = options.squabPath;
  }

  /**
   * Resolution order: explicit option, then environment, then the known app location.
   *
   * An explicitly configured path is used *exclusively* — if the user names a path, silently
   * falling back to a different Xirp install would make the configuration a lie.
   */
  private squabPath(): string | undefined {
    if (this.configuredPath !== undefined) {
      return existsSync(this.configuredPath) ? this.configuredPath : undefined;
    }
    const candidates = [
      process.env.CHIRP_SQUAB_PATH,
      '/Applications/Xirp.app/Contents/Resources/app.asar.unpacked/node_modules/@chirp/squab/dist/cli.js',
    ];
    return candidates.find(
      (candidate): candidate is string => candidate !== undefined && existsSync(candidate),
    );
  }

  availability(): AdapterAvailability {
    const path = this.squabPath();
    if (path === undefined) {
      return {
        available: false,
        detail: 'Xirp CLI not found (CHIRP_SQUAB_PATH unset and no app install detected)',
        hint: 'Run wctx from inside an Xirp session, or set xirp.squabPath in config.json.',
      };
    }

    const probe = this.run(path, ['--session-history'], { tolerateFailure: true });
    if (probe === undefined) {
      return {
        available: false,
        detail: `Xirp CLI found at ${path} but --session-history failed`,
        hint: 'Xirp may not be running. The Claude Code adapter can read harness transcripts directly.',
      };
    }

    const parsed = HistorySchema.safeParse(probe);
    if (!parsed.success) {
      return {
        available: false,
        detail: 'Xirp CLI returned an unrecognized session-history payload',
        hint: 'The adapter pins schema ' + HISTORY_SCHEMA + '; please file an issue.',
      };
    }
    if (parsed.data.schema !== HISTORY_SCHEMA) {
      return {
        available: false,
        detail: `Xirp session-history schema is ${parsed.data.schema}, expected ${HISTORY_SCHEMA}`,
        hint: 'Refusing to guess at an unknown format. See docs/research/xirp.md.',
        version: parsed.data.schema,
      };
    }

    return {
      available: true,
      detail: `${manifestsOf(parsed.data).length} session(s) visible for the current directory`,
      version: `${HISTORY_SCHEMA}, ${process.env.CHIRP_VERSION ?? 'version unknown'}`,
    };
  }

  canHandle(reference: string): boolean {
    // Xirp session ids are UUIDs; a path is somebody else's business.
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference);
  }

  discover(options: DiscoverOptions = {}): DiscoveredSession[] {
    const path = this.squabPath();
    if (path === undefined) return [];

    // --session-history filters by the process working directory, so discovery for a specific
    // repository runs the CLI with that cwd.
    const payload = this.run(path, ['--session-history'], {
      cwd: options.cwd,
      tolerateFailure: true,
    });
    if (payload === undefined) return [];

    const parsed = HistorySchema.safeParse(payload);
    if (!parsed.success) return [];
    if (parsed.data.schema !== HISTORY_SCHEMA) {
      throw new AdapterSchemaMismatch(this.id, HISTORY_SCHEMA, parsed.data.schema);
    }

    const found: DiscoveredSession[] = [];
    for (const manifest of manifestsOf(parsed.data)) {
      const discovered: DiscoveredSession = {
        adapter: this.id,
        reference: manifest.sessionId,
        externalId: manifest.sessionId,
      };
      const cwd = manifest.cwd ?? parsed.data.cwd;
      if (cwd !== undefined) discovered.cwd = cwd;
      if (manifest.currentAgent !== undefined) discovered.agent = manifest.currentAgent;
      if (manifest.createdAt !== undefined) discovered.startedAt = manifest.createdAt;
      if (manifest.currentPath !== undefined) discovered.harnessTranscript = manifest.currentPath;

      // A summary read is cheap and gives the title and message count that make the discover
      // listing useful.
      const summary = this.parseSession(path, manifest.sessionId, { summaryOnly: true });
      if (summary !== undefined) {
        const title = summary.lastUserMessage?.text;
        if (title !== undefined) discovered.title = truncate(title, 100);
        if (summary.messageCount !== undefined) discovered.messageCount = summary.messageCount;
        if (summary.model !== null && summary.model !== undefined) discovered.model = summary.model;
      }
      found.push(discovered);
    }

    return found
      .toSorted((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))
      .slice(0, options.limit ?? 50);
  }

  load(reference: string, options: LoadOptions = {}): NormalizedSession {
    const squab = this.squabPath();
    if (squab === undefined) {
      throw new WctxError('ADAPTER_UNAVAILABLE', 'Xirp CLI not found', {
        hint: 'Set xirp.squabPath in config.json, or import the harness transcript directly.',
      });
    }

    const manifest = this.findManifest(squab, reference);
    const parsed = this.parseSession(squab, reference, {});
    if (parsed === undefined) {
      throw new WctxError('NOT_FOUND', `Xirp session not found: ${reference}`, {
        hint: 'List sessions with `wctx sessions discover --adapter xirp`.',
      });
    }

    // Preferred path: the harness owns the transcript, and its native records are richer than the
    // ParsedSession message list (tool results, error flags, per-record git branch).
    const harnessPath = manifest?.currentPath;
    if (
      harnessPath !== undefined &&
      existsSync(harnessPath) &&
      (manifest?.currentAgent === 'claude' || harnessPath.includes('.claude'))
    ) {
      logger.debug('xirp: delegating to the claude-code adapter', { harnessPath });
      const delegate = new ClaudeCodeAdapter().load(harnessPath, options);
      // The manifest's cwd is authoritative for the Xirp session even when the harness transcript
      // omits it, so it fills any gap rather than being discarded.
      const cwd = delegate.cwd ?? manifest?.cwd;
      const repositoryPath = options.repositoryPath ?? delegate.repositoryPath ?? manifest?.cwd;
      return {
        ...delegate,
        ...(cwd === undefined ? {} : { cwd }),
        ...(repositoryPath === undefined ? {} : { repositoryPath }),
        // Keep Xirp as the source and its session id as the external id: that id is stable across
        // harness moves, while the harness id identifies only the latest leg.
        source: 'xirp',
        externalId: reference,
        agent: manifest?.currentAgent ?? delegate.agent ?? 'xirp',
        metadata: {
          ...delegate.metadata,
          xirp: {
            sessionId: reference,
            harnessSessionId: parsed.sessionId ?? null,
            harnessAgent: manifest?.currentAgent ?? null,
            harnessTranscript: harnessPath,
            historyLength: manifest?.historyLength ?? manifest?.history?.length ?? null,
            xirpVersion: process.env.CHIRP_VERSION ?? null,
            parsedVia: 'harness-transcript',
          },
        },
      };
    }

    // Fallback: normalize the ParsedSession payload itself. This is the path that keeps the adapter
    // working for harnesses whose native format we have not implemented (codex, gemini).
    return this.fromParsedSession(reference, parsed, manifest, options);
  }

  private fromParsedSession(
    sessionId: string,
    parsed: z.infer<typeof ParsedSessionSchema>,
    manifest: z.infer<typeof ManifestSchema> | undefined,
    options: LoadOptions,
  ): NormalizedSession {
    const messages: NormalizedMessage[] = [];
    const events: NormalizedEvent[] = [];
    let cwd = manifest?.cwd;
    let branch: string | undefined;
    let firstTimestamp: string | undefined;
    let lastTimestamp: string | undefined;

    for (const [index, message] of parsed.messages.entries()) {
      const timestamp = toIso(message.ts);
      if (timestamp !== undefined) {
        firstTimestamp ??= timestamp;
        lastTimestamp = timestamp;
      }

      const role = normalizeRole(message.role);
      const id = message.id ?? `msg-${index + 1}`;

      if (message.type === 'tool_use') {
        const raw = RawToolUseSchema.safeParse(message.raw);
        const toolName = raw.success ? raw.data.name : undefined;
        cwd ??= raw.success ? raw.data.cwd : undefined;
        branch ??= raw.success ? raw.data.gitBranch : undefined;

        const toolMessage: NormalizedMessage = { id, role: 'assistant' };
        if (timestamp !== undefined) toolMessage.timestamp = timestamp;
        if (toolName !== undefined) toolMessage.toolName = toolName;
        if (raw.success && raw.data.input !== undefined) toolMessage.toolInput = raw.data.input;
        // Without a tool name, the rendered text ("Read({...})") is still worth keeping.
        if (toolName === undefined && message.text !== undefined) toolMessage.text = message.text;
        messages.push(toolMessage);

        if (toolName !== undefined) {
          const filePath = raw.success ? extractFilePath(raw.data.input) : undefined;
          const event: NormalizedEvent = { type: classifyTool(toolName), toolName };
          if (timestamp !== undefined) event.timestamp = timestamp;
          if (filePath !== undefined) event.filePath = filePath;
          const repositoryPath =
            options.repositoryPath ?? (raw.success ? raw.data.cwd : undefined) ?? cwd;
          if (repositoryPath !== undefined) event.repositoryPath = repositoryPath;
          events.push(event);
        }
        continue;
      }

      if (message.text !== undefined && message.text.trim() !== '') {
        messages.push({
          id,
          role,
          text: message.text,
          ...(timestamp === undefined ? {} : { timestamp }),
        });
      }
    }

    if (messages.length === 0) {
      throw new WctxError('INVALID_INPUT', `Xirp session ${sessionId} contains no messages`, {
        hint: 'A session that has only just started has nothing to import yet.',
      });
    }

    const session: NormalizedSession = {
      source: 'xirp',
      externalId: sessionId,
      title: deriveTitle(
        parsed.nativeName ?? parsed.lastUserMessage?.text ?? undefined,
        messages,
        `Xirp session ${sessionId.slice(0, 8)}`,
      ),
      messages,
      events,
      metadata: {
        xirp: {
          sessionId,
          harnessSessionId: parsed.sessionId ?? null,
          harnessAgent: parsed.agent ?? manifest?.currentAgent ?? null,
          historyLength: manifest?.historyLength ?? manifest?.history?.length ?? null,
          xirpVersion: process.env.CHIRP_VERSION ?? null,
          parsedVia: 'squab-session-parse',
          schema: parsed.schema,
        },
      },
    };

    if (parsed.agent !== undefined) session.agent = parsed.agent;
    if (parsed.model !== null && parsed.model !== undefined) session.model = parsed.model;
    if (parsed.summary !== null && parsed.summary !== undefined) session.summary = parsed.summary;
    const repositoryPath = options.repositoryPath ?? cwd;
    if (cwd !== undefined) session.cwd = cwd;
    if (repositoryPath !== undefined) session.repositoryPath = repositoryPath;
    if (branch !== undefined) session.branch = branch;
    if (firstTimestamp !== undefined) session.startedAt = firstTimestamp;
    else if (manifest?.createdAt !== undefined) session.startedAt = manifest.createdAt;
    if (lastTimestamp !== undefined) session.endedAt = lastTimestamp;

    return session;
  }

  private findManifest(
    squab: string,
    sessionId: string,
  ): z.infer<typeof ManifestSchema> | undefined {
    // A lookup by id works regardless of the current directory and returns the single-manifest form.
    const byId = this.readHistory(squab, ['--session-history', sessionId], sessionId);
    if (byId !== undefined) return byId;

    // Fall back to the list form, which is filtered by the process working directory. This keeps
    // attribution working if the by-id shape changes again.
    return this.readHistory(squab, ['--session-history'], sessionId);
  }

  private readHistory(
    squab: string,
    args: string[],
    sessionId: string,
  ): z.infer<typeof ManifestSchema> | undefined {
    const payload = this.run(squab, args, { tolerateFailure: true });
    if (payload === undefined) return undefined;

    const parsed = HistorySchema.safeParse(payload);
    if (!parsed.success) {
      logger.debug('xirp: unrecognized session-history payload', { args: args.join(' ') });
      return undefined;
    }
    if (parsed.data.schema !== HISTORY_SCHEMA) {
      throw new AdapterSchemaMismatch(this.id, HISTORY_SCHEMA, parsed.data.schema);
    }

    const found = manifestsOf(parsed.data).find((entry) => entry.sessionId === sessionId);
    if (found === undefined) return undefined;
    if (found.schema !== undefined && found.schema !== MANIFEST_SCHEMA) {
      throw new AdapterSchemaMismatch(this.id, MANIFEST_SCHEMA, found.schema);
    }

    // The list form carries cwd at the top level; the single-manifest form carries it per manifest.
    return found.cwd === undefined && parsed.data.cwd !== undefined
      ? { ...found, cwd: parsed.data.cwd }
      : found;
  }

  private parseSession(
    squab: string,
    sessionId: string,
    options: { summaryOnly?: boolean },
  ): z.infer<typeof ParsedSessionSchema> | undefined {
    const args = ['session-parse', sessionId];
    if (options.summaryOnly === true) args.push('--summary');
    const payload = this.run(squab, args, { tolerateFailure: true });
    if (payload === undefined) return undefined;

    const parsed = ParsedSessionSchema.safeParse(payload);
    if (!parsed.success) return undefined;
    if (parsed.data.schema !== PARSED_SCHEMA) {
      throw new AdapterSchemaMismatch(this.id, PARSED_SCHEMA, parsed.data.schema);
    }
    return parsed.data;
  }

  /**
   * Invokes the Xirp CLI with `node`, argument array only — never a shell — and parses stdout as
   * JSON. Failures return undefined so availability checks can degrade rather than throw.
   */
  private run(
    squab: string,
    args: string[],
    options: { cwd?: string; tolerateFailure?: boolean },
  ): unknown {
    try {
      const stdout = execFileSync(process.execPath, [squab, ...args], {
        cwd: options.cwd === undefined ? undefined : canonicalizePath(options.cwd),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
        maxBuffer: 128 * 1024 * 1024,
      });
      return JSON.parse(stdout) as unknown;
    } catch (error) {
      if (options.tolerateFailure === true) {
        logger.debug('xirp cli call failed', {
          args: args.join(' '),
          error: error instanceof Error ? error.message.split('\n')[0] : String(error),
        });
        return undefined;
      }
      throw new WctxError('ADAPTER_UNAVAILABLE', `Xirp CLI call failed: squab ${args.join(' ')}`, {
        cause: error,
      });
    }
  }
}

function normalizeRole(raw: string | undefined): NormalizedMessage['role'] {
  switch ((raw ?? '').toLowerCase()) {
    case 'user':
      return 'user';
    case 'system':
      return 'system';
    case 'tool':
      return 'tool';
    default:
      return 'assistant';
  }
}
