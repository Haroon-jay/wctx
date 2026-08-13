import type { Command } from 'commander';
import { EVIDENCE_KINDS, type EvidenceKind } from '../../evidence/schema.js';
import { search } from '../../retrieval/search.js';
import { freshnessLabel, sanitizeUntrusted, toCompactResults } from '../../retrieval/format.js';
import { relativeAge } from '../../shared/time.js';
import { bold, cyan, dim, excerpt, heading, printJson, println, yellow } from '../output.js';
import { withContext, type Exec } from '../runtime.js';

export function registerSearchCommand(program: Command, exec: Exec): void {
  program
    .command('search')
    .argument('<query...>', 'free text; identifiers and error strings work best')
    .option('--repo <repo>', 'search as if from this repository (drives every structural boost)')
    .option('--workspace <slug>', 'restrict to one workspace')
    .option('--path <path>', 'infer the repository from a filesystem path (defaults to cwd)')
    .option('--no-related', 'do not include evidence from related repositories')
    .option('--kind <kinds>', `comma-separated: ${EVIDENCE_KINDS.join(',')}`)
    .option('--include-inactive', 'include superseded and disputed evidence', false)
    .option('--limit <n>', 'maximum results')
    .option('--prefix', 'prefix-match query tokens (better recall, worse precision)', false)
    .option('--explain', 'show per-signal score components', false)
    .description('search evidence across the workspace')
    .action(
      (
        queryParts: string[],
        options: {
          repo?: string;
          workspace?: string;
          path?: string;
          related: boolean;
          kind?: string;
          includeInactive: boolean;
          limit?: string;
          prefix: boolean;
          explain: boolean;
        },
      ) => {
        exec((global) =>
          withContext(global, (context) => {
            const query = queryParts.join(' ');
            const limit =
              options.limit === undefined ? undefined : Number.parseInt(options.limit, 10);
            const kinds =
              options.kind === undefined
                ? undefined
                : options.kind
                    .split(',')
                    .map((kind) => kind.trim())
                    .filter((kind): kind is EvidenceKind =>
                      (EVIDENCE_KINDS as readonly string[]).includes(kind),
                    );

            const response = search(context.db, context.config, {
              query,
              includeRelatedRepositories: options.related,
              includeInactive: options.includeInactive,
              prefix: options.prefix,
              // With no explicit repository, the current directory is the natural origin: a
              // developer searching from inside a repository means "from here".
              ...(options.repo === undefined
                ? { currentPath: options.path ?? process.cwd() }
                : { repository: options.repo }),
              ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
              ...(kinds === undefined || kinds.length === 0 ? {} : { kinds }),
              ...(limit === undefined || Number.isNaN(limit) ? {} : { limit }),
            });

            if (global.json) {
              printJson({
                query: response.query,
                matchQuery: response.matchQuery,
                origin: response.origin,
                results: toCompactResults(response, context.config.retrieval.excerptChars),
                relatedSessions: response.relatedSessions,
                totalCandidates: response.totalCandidates,
                tookMs: response.tookMs,
              });
              return;
            }

            heading(`${response.results.length} result(s) for "${query}"`);
            if (response.origin?.repositorySlug !== undefined) {
              const related = response.origin.relatedRepositories
                .map((item) => `${item.slug} (${item.direction} · depth ${item.depth})`)
                .join(', ');
              println(
                dim(
                  `  from ${response.origin.repositorySlug}` +
                    (response.origin.workspaceSlugs.length > 0
                      ? ` · workspace ${response.origin.workspaceSlugs.join(', ')}`
                      : '') +
                    (related === '' ? '' : ` · also searching ${related}`),
                ),
              );
            } else {
              println(dim('  no repository context — structural boosts are unavailable'));
            }
            println(dim(`  ${response.totalCandidates} candidate(s) · ${response.tookMs}ms`));
            println();

            for (const result of response.results) {
              const { evidence } = result;
              const fresh = freshnessLabel(evidence);
              const freshText =
                fresh === 'stale' || fresh === 'needs-verification' ? yellow(fresh) : dim(fresh);

              println(
                `${bold(`${result.rank}.`)} ${bold(sanitizeUntrusted(evidence.title).text)}  ${dim(`[${evidence.kind}]`)}`,
              );
              println(
                `   ${dim('score')} ${result.score.toFixed(3)}  ${dim('repo')} ${evidence.repositorySlug ?? dim('—')}` +
                  `  ${dim('commit')} ${evidence.sourceCommit?.slice(0, 7) ?? dim('—')}` +
                  `  ${dim('freshness')} ${freshText}` +
                  (evidence.confidence === undefined
                    ? ''
                    : `  ${dim('confidence')} ${evidence.confidence.toFixed(2)}`),
              );
              println(
                `   ${dim('session')} ${evidence.sessionId} ${dim(`(${evidence.sessionSource ?? 'unknown'}, ${relativeAge(evidence.createdAt)})`)}`,
              );
              println(
                `   ${excerpt(sanitizeUntrusted(evidence.body).text, context.config.retrieval.excerptChars)}`,
              );
              if (evidence.files.length > 0) {
                println(
                  `   ${dim('files')} ${evidence.files
                    .slice(0, 4)
                    .map((file) =>
                      file.symbol === undefined ? file.path : `${file.path}#${file.symbol}`,
                    )
                    .join(', ')}`,
                );
              }
              for (const reason of result.reasons) println(`   ${cyan('·')} ${reason}`);
              if (options.explain) {
                println(
                  `   ${dim('components')} ${Object.entries(result.components)
                    .map(([name, value]) => `${name}=${value.toFixed(3)}`)
                    .join(' ')}`,
                );
              }
              println();
            }

            if (response.results.length === 0) {
              println(dim('  Nothing matched. Try fewer words, or an identifier from the code.'));
            }

            if (response.relatedSessions.length > 0) {
              println(bold('Sessions mentioning the query with no structured evidence yet'));
              for (const session of response.relatedSessions) {
                println(
                  `  ${session.id}  ${excerpt(session.title, 60)}` +
                    (session.repositorySlug === undefined
                      ? ''
                      : dim(`  [${session.repositorySlug}]`)),
                );
              }
              println(dim('  Add findings with `wctx sessions finalize <session-id>`.'));
            }
          }),
        );
      },
    );
}
