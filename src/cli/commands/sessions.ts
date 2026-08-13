import type { Command } from 'commander';
import { requireRepository } from '../../catalog/repositories.js';
import { requireWorkspace } from '../../catalog/workspaces.js';
import { ADAPTER_IDS, type AdapterId } from '../../importers/adapter.js';
import { createAdapters, detectAdapter, getAdapter } from '../../importers/registry.js';
import { TRANSCRIPT_WARNING } from '../../security/redaction.js';
import {
  deleteSession,
  importSession,
  listSessionEvents,
  listSessionRepositories,
  listSessions,
  requireSession,
  sessionActivity,
} from '../../sessions/store.js';
import { canonicalizePath, shortCommit } from '../../git/repository.js';
import { logger } from '../../shared/logger.js';
import { relativeAge } from '../../shared/time.js';
import {
  bold,
  cyan,
  dim,
  excerpt,
  heading,
  keyValues,
  printJson,
  println,
  table,
  yellow,
} from '../output.js';
import { withContext, type Exec } from '../runtime.js';

export function registerSessionCommands(program: Command, exec: Exec): void {
  const sessions = program
    .command('sessions')
    .description('discover, import, and inspect coding-agent sessions');

  sessions
    .command('discover')
    .option('--adapter <id>', `restrict to one adapter: ${ADAPTER_IDS.join(' | ')}`)
    .option('--cwd <path>', 'only sessions whose working directory is inside this path')
    .option('--limit <n>', 'maximum sessions per adapter', '20')
    .description('list sessions available for import (read-only; nothing is imported)')
    .action((options: { adapter?: string; cwd?: string; limit: string }) => {
      exec((global) =>
        withContext(global, (context) => {
          const limit = Number.parseInt(options.limit, 10);
          const adapters =
            options.adapter === undefined
              ? createAdapters(context.config)
              : [getAdapter(assertAdapterId(options.adapter), context.config)];

          const rows: Array<Record<string, unknown>> = [];
          const problems: string[] = [];

          for (const adapter of adapters) {
            const availability = adapter.availability();
            if (!availability.available) {
              problems.push(`${adapter.id}: ${availability.detail}`);
              continue;
            }
            try {
              const discovered = adapter.discover({
                ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
                limit: Number.isNaN(limit) ? 20 : limit,
              });
              for (const session of discovered) {
                // Mark what is already imported so a repeated discover is useful rather than noisy.
                const existing =
                  session.externalId === undefined
                    ? undefined
                    : context.db
                        .prepare<[string], { id: string }>(
                          `SELECT id FROM sessions WHERE external_id = ?`,
                        )
                        .get(session.externalId);
                rows.push({
                  ...session,
                  imported: existing !== undefined,
                  sessionId: existing?.id,
                });
              }
            } catch (error) {
              problems.push(
                `${adapter.id}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }

          // The same session is visible through more than one adapter: Xirp orchestrates a harness
          // and reports that harness's transcript path, which the Claude Code adapter also finds.
          // Prefer the Xirp entry — its session id is stable across harness moves and forks — and
          // annotate it rather than listing the same work twice.
          const harnessPaths = new Map<string, string>();
          for (const row of rows) {
            if (typeof row.harnessTranscript === 'string') {
              harnessPaths.set(canonicalizePath(row.harnessTranscript), String(row.adapter));
            }
          }
          const deduped = rows.filter(
            (row) =>
              !(
                row.adapter !== 'xirp' && harnessPaths.has(canonicalizePath(String(row.reference)))
              ),
          );
          const collapsed = rows.length - deduped.length;

          if (global.json) {
            printJson({ sessions: deduped, collapsedDuplicates: collapsed, problems });
            return;
          }

          heading(`Discoverable sessions (${deduped.length})`);
          table(
            ['ADAPTER', 'REFERENCE', 'TITLE', 'CWD', 'MSGS', 'WHEN', 'STATUS'],
            deduped.map((row) => [
              String(row.adapter),
              excerpt(String(row.reference), 36),
              row.title === undefined ? dim('—') : excerpt(String(row.title), 40),
              row.cwd === undefined ? dim('—') : excerpt(String(row.cwd), 34),
              row.messageCount === undefined ? dim('—') : String(row.messageCount),
              relativeAge(row.startedAt as string | undefined),
              row.imported === true ? dim('imported') : cyan('new'),
            ]),
          );
          if (collapsed > 0) {
            println();
            println(
              dim(
                `  ${collapsed} duplicate listing(s) hidden: the same session is also visible ` +
                  'through its underlying harness. Importing via xirp keeps the stable session id.',
              ),
            );
          }
          if (problems.length > 0) {
            println();
            println(bold('Adapters not used'));
            for (const problem of problems) println(`  ${dim(problem)}`);
          }
          if (deduped.length > 0) {
            println();
            println(dim('  Import one: wctx sessions import <reference>'));
          }
        }),
      );
    });

  sessions
    .command('import')
    .argument('<reference>', 'transcript path, or an adapter-specific session id')
    .option('--adapter <id>', `force an adapter: ${ADAPTER_IDS.join(' | ')}`)
    .option('--workspace <slug>', 'attribute the session to this workspace')
    .option('--repo <repo>', 'attribute the session to this repository')
    .option('--no-transcript', 'do not copy the transcript into local storage')
    .option('--force', 'import again even if the same content is already present', false)
    .option('--yes', 'skip the transcript sensitivity notice', false)
    .description('import a completed session')
    .action(
      (
        reference: string,
        options: {
          adapter?: string;
          workspace?: string;
          repo?: string;
          transcript: boolean;
          force: boolean;
          yes: boolean;
        },
      ) => {
        exec((global) =>
          withContext(global, (context) => {
            const adapter =
              options.adapter === undefined
                ? detectAdapter(reference, context.config)
                : getAdapter(assertAdapterId(options.adapter), context.config);

            // The notice goes to stderr: it is a diagnostic, and stdout must stay parseable.
            if (options.transcript && !options.yes && !global.json) {
              logger.warn(`storing a raw transcript locally\n${TRANSCRIPT_WARNING}`);
            }

            const normalized = adapter.load(reference);
            const result = importSession(context.db, normalized, {
              paths: context.paths,
              config: context.config,
              storeTranscript: options.transcript,
              force: options.force,
              ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
              ...(options.repo === undefined ? {} : { repository: options.repo }),
            });

            if (global.json) {
              printJson(result);
              return;
            }

            const { session } = result;
            println(`Imported ${bold(session.id)} via ${session.source}`);
            keyValues([
              ['title', session.title],
              ['external id', session.externalId],
              ['agent / model', [session.agent, session.model].filter(Boolean).join(' / ')],
              ['repository', session.primaryRepositorySlug],
              ['workspace', session.workspaceSlug],
              ['branch', session.branch],
              ['source commit', shortCommit(session.startCommit)],
              ['messages', String(session.messageCount)],
              ['events', String(result.eventCount)],
              ['transcript', session.rawTranscriptPath],
            ]);

            if (result.repositories.length > 1) {
              println();
              println(bold('Repositories touched'));
              table(
                ['REPO', 'ROLE'],
                result.repositories.map((entry) => [entry.slug, entry.role]),
              );
            }

            const redactions = Object.entries(result.redactionCounts);
            if (redactions.length > 0) {
              println();
              println(
                `${yellow('redacted')} ${redactions.map(([name, n]) => `${name} ×${n}`).join(', ')} ` +
                  dim('(pattern-based; not a guarantee)'),
              );
            }

            if (result.unattributed !== undefined) {
              println();
              println(`${yellow('note')} ${result.unattributed}`);
              println(
                dim('       Register the repository, then re-import with --force, or pass --repo.'),
              );
            }

            println();
            println(dim(`  Add findings: wctx sessions finalize ${session.id}`));
          }),
        );
      },
    );

  sessions
    .command('list')
    .option('--workspace <slug>')
    .option('--repo <repo>')
    .option('--source <source>', 'xirp | claude-code | codex | generic-jsonl | manual')
    .option('--limit <n>', 'maximum sessions', '20')
    .description('list imported sessions')
    .action((options: { workspace?: string; repo?: string; source?: string; limit: string }) => {
      exec((global) =>
        withContext(global, (context) => {
          const limit = Number.parseInt(options.limit, 10);
          const found = listSessions(context.db, {
            limit: Number.isNaN(limit) ? 20 : limit,
            ...(options.workspace === undefined
              ? {}
              : { workspaceId: requireWorkspace(context.db, options.workspace).id }),
            ...(options.repo === undefined
              ? {}
              : { repositoryId: requireRepository(context.db, options.repo).id }),
            ...(options.source === undefined
              ? {}
              : {
                  source: options.source as
                    'xirp' | 'claude-code' | 'codex' | 'generic-jsonl' | 'manual',
                }),
          });

          if (global.json) {
            printJson(found);
            return;
          }

          heading(`Sessions (${found.length})`);
          table(
            ['ID', 'SOURCE', 'TITLE', 'REPO', 'COMMIT', 'MSGS', 'WHEN'],
            found.map((session) => [
              session.id,
              session.source,
              excerpt(session.title, 40),
              session.primaryRepositorySlug,
              shortCommit(session.startCommit),
              String(session.messageCount),
              relativeAge(session.startedAt ?? session.createdAt),
            ]),
          );
        }),
      );
    });

  sessions
    .command('show')
    .argument('<session-id>')
    .option('--events', 'list every recorded event', false)
    .description('show a session with its provenance and deterministic activity')
    .action((sessionId: string, options: { events: boolean }) => {
      exec((global) =>
        withContext(global, (context) => {
          const session = requireSession(context.db, sessionId);
          const repositories = listSessionRepositories(context.db, session.id);
          const activity = sessionActivity(context.db, session.id);
          const events = options.events ? listSessionEvents(context.db, session.id) : [];

          if (global.json) {
            printJson({ session, repositories, activity, ...(options.events ? { events } : {}) });
            return;
          }

          heading(session.title);
          keyValues([
            ['id', session.id],
            ['source', session.source],
            ['external id', session.externalId],
            ['agent / model', [session.agent, session.model].filter(Boolean).join(' / ')],
            ['repository', session.primaryRepositorySlug],
            ['workspace', session.workspaceSlug],
            ['branch', session.branch],
            ['source commit', shortCommit(session.startCommit)],
            ['cwd', session.cwd],
            ['started', session.startedAt],
            ['status', session.status],
            ['messages', String(session.messageCount)],
            ['transcript', session.rawTranscriptPath],
          ]);

          if (session.summary !== undefined) {
            println();
            println(bold('Summary'));
            println(`  ${session.summary}`);
          }

          println();
          println(bold('Repositories'));
          table(
            ['REPO', 'ROLE'],
            repositories.map((entry) => [entry.slug, entry.role]),
          );

          println();
          println(bold('Deterministic activity'));
          keyValues([
            ['files read', String(activity.filesRead.length)],
            ['files written', String(activity.filesWritten.length)],
            ['files edited', String(activity.filesEdited.length)],
            ['commands', String(activity.commands.length)],
            ['searches', String(activity.searches.length)],
            ['errors', String(activity.errors)],
          ]);

          const touched = [
            ...activity.filesEdited,
            ...activity.filesWritten,
            ...activity.filesRead,
          ];
          if (touched.length > 0) {
            println();
            println(bold('Files touched'));
            for (const path of touched.slice(0, 12)) println(`  ${path}`);
            if (touched.length > 12) println(dim(`  … and ${touched.length - 12} more`));
          }

          if (options.events) {
            println();
            println(bold(`Events (${events.length})`));
            table(
              ['SEQ', 'TYPE', 'TOOL', 'PATH', 'DETAIL'],
              events.map((event) => [
                String(event.seq),
                event.type,
                event.toolName,
                event.filePath === undefined ? undefined : excerpt(event.filePath, 40),
                event.detail === undefined ? undefined : excerpt(event.detail, 40),
              ]),
            );
          }
        }),
      );
    });

  sessions
    .command('delete')
    .argument('<session-id>')
    .option('--keep-transcript', 'keep the local transcript copies', false)
    .option('--yes', 'confirm deletion', false)
    .description('delete a session, its evidence, and its stored transcripts')
    .action((sessionId: string, options: { keepTranscript: boolean; yes: boolean }) => {
      exec((global) =>
        withContext(global, (context) => {
          const session = requireSession(context.db, sessionId);
          if (!options.yes) {
            println(
              `This deletes session ${bold(session.id)}, its evidence, and its stored transcripts.`,
            );
            println(`Re-run with ${bold('--yes')} to confirm.`);
            process.exitCode = 1;
            return;
          }
          const result = deleteSession(context.db, session.id, {
            keepTranscript: options.keepTranscript,
          });
          if (global.json) {
            printJson(result);
            return;
          }
          println(
            `Deleted ${bold(result.id)}: ${result.removedEvidence} evidence item(s), ` +
              `${result.removedTranscripts.length} transcript file(s).`,
          );
        }),
      );
    });
}

function assertAdapterId(value: string): AdapterId {
  if ((ADAPTER_IDS as readonly string[]).includes(value)) return value as AdapterId;
  throw new Error(`Unknown adapter: ${value}. Known adapters: ${ADAPTER_IDS.join(', ')}`);
}
