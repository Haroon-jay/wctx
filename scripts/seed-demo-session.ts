#!/usr/bin/env tsx
/**
 * Seeds Session A: the investigation that ran in docs-ui-demo and discovered the cause in
 * upload-sdk-demo.
 *
 * The transcript is a fixture rendered with the demo repositories' real paths, imported through the
 * ordinary generic-JSONL adapter, and its evidence is attached through the same schemas the MCP
 * write tool uses. No shortcut path exists for the demo: if this works, the real import works.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openContext } from '../src/db/connection.js';
import { FixtureExtractor } from '../src/evidence/extract.js';
import { finalizeSession } from '../src/evidence/store.js';
import { GenericJsonlAdapter } from '../src/importers/generic-jsonl.js';
import { importSession, type StoredSession } from '../src/sessions/store.js';
import { DEMO_DATA_DIR, DEMO_ROOT } from './lib/demo-repos.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): string => join(here, '..', 'tests', 'fixtures', name);

export interface SeedResult {
  session: StoredSession;
  evidenceCount: number;
  transcriptPath: string;
}

export async function seedDemoSession(options: { quiet?: boolean } = {}): Promise<SeedResult> {
  const log = (line: string): void => {
    if (options.quiet !== true) process.stdout.write(`${line}\n`);
  };

  // Render the fixture transcript against the demo repositories' actual paths.
  const rendered = readFileSync(fixture('session-a.jsonl'), 'utf8')
    .replaceAll('__DOCS_UI_PATH__', join(DEMO_ROOT, 'docs-ui-demo'))
    .replaceAll('__UPLOAD_SDK_PATH__', join(DEMO_ROOT, 'upload-sdk-demo'));
  const transcriptPath = join(DEMO_ROOT, 'session-a.jsonl');
  writeFileSync(transcriptPath, rendered, 'utf8');

  const context = openContext({ dataDir: DEMO_DATA_DIR });
  try {
    log(`  wctx sessions import ${transcriptPath}`);
    const imported = importSession(context.db, new GenericJsonlAdapter().load(transcriptPath), {
      paths: context.paths,
      config: context.config,
      force: true,
    });

    log(
      `  wctx sessions finalize ${imported.session.id} --fixture tests/fixtures/evidence-session-a.json`,
    );
    const bundle = await new FixtureExtractor(fixture('evidence-session-a.json')).extract();
    const finalized = finalizeSession(
      context.db,
      {
        sessionId: imported.session.id,
        summary: bundle.summary ?? '',
        findings: bundle.items.filter((item) => item.kind === 'finding'),
        decisions: bundle.items.filter((item) => item.kind === 'decision'),
        unresolvedQuestions: bundle.items.filter((item) => item.kind === 'unresolved_question'),
      },
      { extractor: bundle.extractor },
    );

    return {
      session: imported.session,
      evidenceCount: finalized.created.length,
      transcriptPath,
    };
  } finally {
    context.close();
  }
}

const isMain = process.argv[1]?.endsWith('seed-demo-session.ts') === true;
if (isMain) {
  const result = await seedDemoSession();
  process.stdout.write(
    `\nSeeded ${result.session.id} with ${result.evidenceCount} evidence item(s).\n`,
  );
}
