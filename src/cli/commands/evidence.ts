import { readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { requireRepository } from '../../catalog/repositories.js';
import { requireWorkspace } from '../../catalog/workspaces.js';
import {
  deleteEvidence,
  finalizeSession,
  listEvidence,
  listRelatedEvidence,
  relateEvidence,
  requireEvidence,
  updateEvidence,
} from '../../evidence/store.js';
import { FixtureExtractor } from '../../evidence/extract.js';
import {
  EVIDENCE_KINDS,
  EvidenceRelationTypeSchema,
  EvidenceStatusSchema,
  type EvidenceKind,
} from '../../evidence/schema.js';
import { requireSession } from '../../sessions/store.js';
import { freshnessLabel, sanitizeUntrusted } from '../../retrieval/format.js';
import { relativeAge } from '../../shared/time.js';
import {
  bold,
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

export function registerEvidenceCommands(program: Command, exec: Exec): void {
  const evidence = program.command('evidence').description('inspect and manage stored evidence');

  evidence
    .command('list')
    .option('--session <session-id>')
    .option('--repo <repo>')
    .option('--workspace <slug>')
    .option('--kind <kinds>', `comma-separated: ${EVIDENCE_KINDS.join(',')}`)
    .option('--status <status>', 'active | stale | disputed | superseded')
    .option('--limit <n>', 'maximum items', '20')
    .description('list evidence')
    .action(
      (options: {
        session?: string;
        repo?: string;
        workspace?: string;
        kind?: string;
        status?: string;
        limit: string;
      }) => {
        exec((global) =>
          withContext(global, (context) => {
            const limit = Number.parseInt(options.limit, 10);
            const kinds = options.kind
              ?.split(',')
              .map((kind) => kind.trim())
              .filter((kind): kind is EvidenceKind =>
                (EVIDENCE_KINDS as readonly string[]).includes(kind),
              );

            const items = listEvidence(context.db, {
              limit: Number.isNaN(limit) ? 20 : limit,
              ...(options.session === undefined
                ? {}
                : { sessionId: requireSession(context.db, options.session).id }),
              ...(options.repo === undefined
                ? {}
                : { repositoryId: requireRepository(context.db, options.repo).id }),
              ...(options.workspace === undefined
                ? {}
                : { workspaceId: requireWorkspace(context.db, options.workspace).id }),
              ...(kinds === undefined || kinds.length === 0 ? {} : { kinds }),
              ...(options.status === undefined
                ? {}
                : { status: EvidenceStatusSchema.parse(options.status) }),
            });

            if (global.json) {
              printJson(items);
              return;
            }

            heading(`Evidence (${items.length})`);
            table(
              ['ID', 'KIND', 'TITLE', 'REPO', 'STATUS', 'FRESHNESS', 'CONF', 'WHEN'],
              items.map((item) => [
                item.id,
                item.kind,
                excerpt(sanitizeUntrusted(item.title).text, 44),
                item.repositorySlug,
                item.status,
                freshnessLabel(item),
                item.confidence === undefined ? undefined : item.confidence.toFixed(2),
                relativeAge(item.createdAt),
              ]),
            );
          }),
        );
      },
    );

  evidence
    .command('show')
    .argument('<evidence-id>')
    .description('show one evidence item with full provenance')
    .action((id: string) => {
      exec((global) =>
        withContext(global, (context) => {
          const item = requireEvidence(context.db, id);
          const related = listRelatedEvidence(context.db, item.id);

          if (global.json) {
            printJson({ evidence: item, related });
            return;
          }

          const sanitizedTitle = sanitizeUntrusted(item.title);
          const sanitizedBody = sanitizeUntrusted(item.body);

          heading(sanitizedTitle.text);
          keyValues([
            ['id', item.id],
            ['kind', item.kind],
            ['status', item.status],
            ['confidence', item.confidence?.toFixed(2)],
            ['reviewed', item.reviewed ? 'yes' : 'no'],
            ['extractor', item.extractor],
            ['repository', item.repositorySlug],
            ['workspace', item.workspaceSlug],
            ['source session', `${item.sessionId} (${item.sessionSource ?? 'unknown'})`],
            ['session title', item.sessionTitle],
            ['source commit', item.sourceCommit],
            ['captured', `${item.createdAt} (${relativeAge(item.createdAt)})`],
            [
              'freshness',
              item.freshness === undefined
                ? 'unchecked — run `wctx evidence verify <id>`'
                : `${freshnessLabel(item)} (checked ${relativeAge(item.freshness.checkedAt)})`,
            ],
          ]);

          println();
          println(bold('Body'));
          for (const line of sanitizedBody.text.split('\n')) println(`  ${line}`);
          if (sanitizedBody.neutralized > 0) {
            println();
            println(
              `${yellow('note')} ${sanitizedBody.neutralized} instruction-like line(s) neutralised ` +
                dim('(transcript text is untrusted data)'),
            );
          }

          if (item.freshness?.explanation !== undefined) {
            println();
            println(bold('Freshness'));
            println(`  ${item.freshness.explanation}`);
          }

          println();
          println(bold('Files and symbols'));
          table(
            ['PATH', 'SYMBOL', 'LINES', 'RELATION', 'REPO'],
            item.files.map((file) => [
              file.path,
              file.symbol,
              file.lineStart === undefined
                ? undefined
                : `${file.lineStart}${file.lineEnd === undefined ? '' : `-${file.lineEnd}`}`,
              file.relation,
              file.repositorySlug,
            ]),
          );

          if (related.length > 0) {
            println();
            println(bold('Related evidence'));
            table(
              ['ID', 'TYPE', 'DIRECTION', 'TITLE'],
              related.map((entry) => [
                entry.id,
                entry.type,
                entry.direction,
                excerpt(entry.title, 44),
              ]),
            );
          }
        }),
      );
    });

  evidence
    .command('review')
    .argument('<evidence-id>')
    .option('--status <status>', 'active | stale | disputed | superseded')
    .option('--confidence <n>', 'set confidence 0-1')
    .option('--unreviewed', 'mark as not reviewed', false)
    .description('mark evidence reviewed, or adjust its status and confidence')
    .action(
      (id: string, options: { status?: string; confidence?: string; unreviewed: boolean }) => {
        exec((global) =>
          withContext(global, (context) => {
            const confidence =
              options.confidence === undefined ? undefined : Number.parseFloat(options.confidence);
            const updated = updateEvidence(context.db, id, {
              reviewed: !options.unreviewed,
              ...(options.status === undefined
                ? {}
                : { status: EvidenceStatusSchema.parse(options.status) }),
              ...(confidence === undefined || Number.isNaN(confidence) ? {} : { confidence }),
            });
            if (global.json) {
              printJson(updated);
              return;
            }
            println(
              `Updated ${bold(updated.id)}: status=${updated.status}, reviewed=${updated.reviewed ? 'yes' : 'no'}` +
                (updated.confidence === undefined
                  ? ''
                  : `, confidence=${updated.confidence.toFixed(2)}`),
            );
          }),
        );
      },
    );

  evidence
    .command('relate')
    .argument('<source-id>')
    .argument('<target-id>')
    .requiredOption('--type <type>', 'supports | contradicts | supersedes | extends | related')
    .description('relate two evidence items (supersedes also marks the target superseded)')
    .action((sourceId: string, targetId: string, options: { type: string }) => {
      exec((global) =>
        withContext(global, (context) => {
          const type = EvidenceRelationTypeSchema.parse(options.type);
          relateEvidence(context.db, sourceId, targetId, type);
          if (global.json) {
            printJson({ sourceId, targetId, type });
            return;
          }
          println(`Related ${bold(sourceId)} --${type}--> ${bold(targetId)}`);
          if (type === 'supersedes') {
            println(
              dim('  The target is now marked superseded and will rank below its replacement.'),
            );
          }
        }),
      );
    });

  evidence
    .command('delete')
    .argument('<evidence-id>')
    .option('--yes', 'confirm deletion', false)
    .description('delete one evidence item (the session and transcript are kept)')
    .action((id: string, options: { yes: boolean }) => {
      exec((global) =>
        withContext(global, (context) => {
          const item = requireEvidence(context.db, id);
          if (!options.yes) {
            println(`This deletes evidence ${bold(item.id)}: ${excerpt(item.title, 60)}`);
            println(`Re-run with ${bold('--yes')} to confirm.`);
            process.exitCode = 1;
            return;
          }
          const deleted = deleteEvidence(context.db, item.id);
          if (global.json) {
            printJson({ deleted });
            return;
          }
          println(`Deleted ${bold(deleted)}`);
        }),
      );
    });

  // `sessions finalize` lives here because it is an evidence-writing command that happens to be
  // addressed by session id.
  const sessions = program.commands.find((command) => command.name() === 'sessions');
  const finalize = (sessions ?? program)
    .command('finalize')
    .argument('<session-id>')
    .option('--fixture <path>', 'JSON file with summary, findings, decisions, unresolvedQuestions')
    .option('--json-input <path>', 'a full finalize_session payload as JSON')
    .option('--summary <text>', 'session summary (when not using a fixture)')
    .option('--finding <text>', 'add a finding as "Title :: body" (repeatable)', collect, [])
    .option('--decision <text>', 'add a decision as "Title :: body" (repeatable)', collect, [])
    .option(
      '--question <text>',
      'add an unresolved question as "Title :: body" (repeatable)',
      collect,
      [],
    )
    .option(
      '--repo <repo>',
      'repository these items are about (defaults to the session repository)',
    )
    .option('--file <path>', 'file reference as "path" or "path#symbol" (repeatable)', collect, [])
    .option('--keep-open', 'do not mark the session processed', false)
    .description('attach a summary and structured evidence to an imported session');

  finalize.action(
    (
      sessionId: string,
      options: {
        fixture?: string;
        jsonInput?: string;
        summary?: string;
        finding: string[];
        decision: string[];
        question: string[];
        repo?: string;
        file: string[];
        keepOpen: boolean;
      },
    ) => {
      exec((global) =>
        withContext(global, (context) => {
          const session = requireSession(context.db, sessionId);
          const files = options.file.map((entry) => {
            const [path, symbol] = entry.split('#');
            return {
              path: path ?? entry,
              ...(symbol === undefined ? {} : { symbol }),
              ...(options.repo === undefined ? {} : { repository: options.repo }),
            };
          });

          let payload: Record<string, unknown>;
          let extractor: string;

          if (options.jsonInput !== undefined) {
            payload = {
              ...(JSON.parse(readFileSync(options.jsonInput, 'utf8')) as Record<string, unknown>),
              sessionId: session.id,
            };
            extractor = `json:${options.jsonInput.split('/').pop() ?? options.jsonInput}`;
          } else if (options.fixture !== undefined) {
            const bundle = new FixtureExtractor(options.fixture).extract();
            // FixtureExtractor is sync under the hood; awaiting keeps the interface honest.
            return bundle.then((resolved) => {
              const result = finalizeSession(
                context.db,
                {
                  sessionId: session.id,
                  summary: options.summary ?? resolved.summary ?? session.title,
                  findings: resolved.items.filter((item) => item.kind === 'finding'),
                  decisions: resolved.items.filter((item) => item.kind === 'decision'),
                  unresolvedQuestions: resolved.items.filter(
                    (item) => item.kind === 'unresolved_question',
                  ),
                  constraints: resolved.items.filter((item) => item.kind === 'constraint'),
                  markProcessed: !options.keepOpen,
                },
                { extractor: resolved.extractor },
              );
              printFinalize(result, global.json);
            });
          } else {
            payload = {
              sessionId: session.id,
              summary: options.summary ?? session.title,
              findings: options.finding.map((entry) => toItem(entry, options.repo, files)),
              decisions: options.decision.map((entry) => toItem(entry, options.repo, files)),
              unresolvedQuestions: options.question.map((entry) =>
                toItem(entry, options.repo, files),
              ),
              markProcessed: !options.keepOpen,
            };
            extractor = 'manual';
          }

          const result = finalizeSession(context.db, payload, { extractor });
          printFinalize(result, global.json);
        }),
      );
    },
  );
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** Parses `"Title :: body"`, falling back to using the whole string as both. */
function toItem(
  entry: string,
  repository: string | undefined,
  files: Array<Record<string, unknown>>,
): Record<string, unknown> {
  const [title, ...bodyParts] = entry.split('::');
  const trimmedTitle = (title ?? entry).trim();
  const body = bodyParts.join('::').trim();
  return {
    title: trimmedTitle,
    body: body === '' ? trimmedTitle : body,
    ...(repository === undefined ? {} : { repository }),
    ...(files.length === 0 ? {} : { files }),
  };
}

function printFinalize(
  result: {
    sessionId: string;
    created: Array<{ id: string; kind: string; title: string }>;
    countsByKind: Record<string, number>;
  },
  json: boolean,
): void {
  if (json) {
    printJson(result);
    return;
  }
  println(`Finalized ${bold(result.sessionId)} with ${result.created.length} evidence item(s)`);
  for (const [kind, count] of Object.entries(result.countsByKind)) {
    println(`  ${dim(kind.padEnd(20))} ${count}`);
  }
  println();
  for (const item of result.created) {
    println(`  ${item.id}  ${dim(`[${item.kind}]`)} ${excerpt(item.title, 60)}`);
  }
}
