import { readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { ADAPTER_IDS, type AdapterId } from '../../importers/adapter.js';
import { ambientSessionReference, captureSession } from '../../sessions/capture.js';
import { shortCommit } from '../../git/repository.js';
import { bold, cyan, dim, excerpt, keyValues, printJson, println, yellow } from '../output.js';
import { withContext, type Exec } from '../runtime.js';

/**
 * `wctx capture` — the one command you run at the end of a session.
 *
 * Deliberately the shortest path from "we learned something" to "a future session can find it": it
 * imports the session if needed and records the evidence in a single step, defaulting to the session
 * it is running inside.
 */
export function registerCaptureCommand(program: Command, exec: Exec): void {
  program
    .command('capture')
    .argument('[session]', 'session id or transcript path (defaults to the current session)')
    .option('--summary <text>', 'what this session was about')
    .option(
      '--finding <text>',
      'a finding as "Title :: body" (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option(
      '--decision <text>',
      'a decision as "Title :: body" (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option(
      '--question <text>',
      'an unresolved question as "Title :: body" (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option(
      '--repo <repo>',
      'repository these items are about (defaults to the session repository)',
    )
    .option(
      '--file <path>',
      'file reference as "path" or "path#symbol" (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option('--json-input <path>', 'read a full evidence payload from JSON instead of flags')
    .option('--adapter <id>', `force an adapter: ${ADAPTER_IDS.join(' | ')}`)
    .option('--workspace <slug>', 'attribute the session to this workspace')
    .option('--no-transcript', 'do not copy the transcript into local storage')
    .option('--keep-open', 'do not mark the session processed', false)
    .description('import the current session if needed and record what it learned, in one step')
    .action(
      (
        session: string | undefined,
        options: {
          summary?: string;
          finding: string[];
          decision: string[];
          question: string[];
          repo?: string;
          file: string[];
          jsonInput?: string;
          adapter?: string;
          workspace?: string;
          transcript: boolean;
          keepOpen: boolean;
        },
      ) => {
        exec((global) =>
          withContext(global, (context) => {
            const files = options.file.map((entry) => {
              const [path, symbol] = entry.split('#');
              return {
                path: path ?? entry,
                ...(symbol === undefined ? {} : { symbol }),
                ...(options.repo === undefined ? {} : { repository: options.repo }),
              };
            });

            const toItem = (entry: string): Record<string, unknown> => {
              const [title, ...rest] = entry.split('::');
              const trimmed = (title ?? entry).trim();
              const body = rest.join('::').trim();
              return {
                title: trimmed,
                body: body === '' ? trimmed : body,
                ...(options.repo === undefined ? {} : { repository: options.repo }),
                ...(files.length === 0 ? {} : { files }),
              };
            };

            const fromFile =
              options.jsonInput === undefined
                ? undefined
                : (JSON.parse(readFileSync(options.jsonInput, 'utf8')) as Record<string, unknown>);

            const evidence = {
              // Left undefined on purpose when unspecified: captureSession then derives a factual
              // summary from recorded activity instead of storing a placeholder.
              ...((options.summary ?? (fromFile?.summary as string | undefined)) === undefined
                ? {}
                : { summary: options.summary ?? (fromFile?.summary as string) }),
              findings: (fromFile?.findings as unknown[]) ?? options.finding.map(toItem),
              decisions: (fromFile?.decisions as unknown[]) ?? options.decision.map(toItem),
              unresolvedQuestions:
                (fromFile?.unresolvedQuestions as unknown[]) ?? options.question.map(toItem),
              constraints: (fromFile?.constraints as unknown[]) ?? [],
              markProcessed: !options.keepOpen,
            };

            const result = captureSession(context.db, {
              paths: context.paths,
              config: context.config,
              evidence,
              storeTranscript: options.transcript,
              extractor: options.jsonInput === undefined ? 'capture' : `capture:json`,
              ...(session === undefined ? {} : { reference: session }),
              ...(options.adapter === undefined ? {} : { adapter: options.adapter as AdapterId }),
              ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
              ...(options.repo === undefined ? {} : { repository: options.repo }),
            });

            if (global.json) {
              printJson(result);
              return;
            }

            println(
              `${result.imported ? 'Imported and captured' : 'Captured into'} ${bold(result.session.id)}`,
            );
            keyValues([
              ['session', excerpt(result.session.title, 64)],
              ['source', result.session.source],
              ['repository', result.session.primaryRepositorySlug],
              ['workspace', result.session.workspaceSlug],
              ['commit', shortCommit(result.session.startCommit)],
              ['evidence recorded', String(result.created.length)],
            ]);

            if (result.created.length === 0) {
              println();
              println(
                `${yellow('note')} no evidence was recorded — the session is stored with its ` +
                  'provenance and activity, but nothing will surface in a search.',
              );
              println(
                dim('       Add findings with --finding "Title :: body", or ask your agent to.'),
              );
              return;
            }

            println();
            for (const item of result.created) {
              println(`  ${item.id}  ${dim(`[${item.kind}]`)} ${excerpt(item.title, 60)}`);
            }
            println();
            println(
              dim('  A future session in this or a related repository will find these: ') +
                cyan(`wctx search "<question>"`),
            );
          }),
        );
      },
    );

  // Surfaced in `--help` so the zero-argument form is discoverable.
  const ambient = ambientSessionReference();
  if (ambient !== undefined) {
    program.addHelpText(
      'after',
      `\nCurrent session detected (${ambient.slice(0, 8)}…) — \`wctx capture --summary "…"\` will use it.\n`,
    );
  }
}
