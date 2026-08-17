import { describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { XirpAdapter } from '../../src/importers/xirp.js';
import { tempDir } from '../helpers/temp.js';

/**
 * Xirp adapter regression tests against **real captured payload shapes**.
 *
 * `tests/fixtures/xirp-session-history.json` holds the actual output of
 * `squab --session-history [<id>]` from Xirp 0.12.1, with session ids, paths, and the home directory
 * replaced by synthetic values.
 *
 * These exist because of a bug that only a live import could find. `--session-history` returns two
 * different shapes under the same schema string, distinguished by `kind`:
 *
 *   kind: "list"     → { manifests: [ … ] }
 *   kind: "manifest" → { manifest: { … } }   ← returned when an id is passed
 *
 * The adapter originally handled only the list form. Because `manifests` defaulted to an empty array,
 * the single-manifest payload *passed* validation while yielding no manifest, so the adapter fell back
 * to the ParsedSession path — which carries no working directory. Importing a real session therefore
 * produced no repository, no branch, and no commit: silently useless provenance for exactly the
 * cross-repository case this project exists to serve.
 *
 * To regenerate the fixture from inside an Xirp session:
 *   node "$CHIRP_SQUAB_PATH" --session-history "$CHIRP_SESSION_ID"   # kind: manifest
 *   node "$CHIRP_SQUAB_PATH" --session-history                        # kind: list
 * then replace ids, paths, and the home directory with synthetic values.
 */

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(
  readFileSync(join(here, '..', 'fixtures', 'xirp-session-history.json'), 'utf8'),
) as { byId: unknown; list: unknown };

const SESSION_ID = '00000000-1111-4222-8333-444444444444';

/**
 * Builds a fake `squab` CLI that echoes a canned payload for a given argument list.
 *
 * The adapter shells out to `node <squabPath> …`, so a script on disk is the honest way to test it:
 * it exercises argument passing, stdout parsing, and error handling rather than mocking them away.
 */
function fakeSquab(responses: Record<string, unknown>): string {
  const dir = tempDir('wctx-fake-squab-');
  const path = join(dir, 'cli.js');
  writeFileSync(
    path,
    `const responses = ${JSON.stringify(responses)};
const key = process.argv.slice(2).join(' ');
if (Object.prototype.hasOwnProperty.call(responses, key)) {
  process.stdout.write(JSON.stringify(responses[key]));
  process.exit(0);
}
process.stderr.write('unexpected args: ' + key + '\\n');
process.exit(1);
`,
    'utf8',
  );
  chmodSync(path, 0o755);
  return path;
}

/** A minimal Claude Code transcript at the path the manifest points to. */
function writeHarnessTranscript(target: string, cwd: string): void {
  mkdirSync(dirname(target), { recursive: true });
  const records = [
    { type: 'ai-title', aiTitle: 'Investigate the upload path', sessionId: 'harness-1' },
    {
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-08-13T17:27:18.387Z',
      sessionId: 'harness-1',
      cwd,
      gitBranch: 'main',
      version: '2.1.231',
      message: { role: 'user', content: 'why does the upload fail?' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: '2026-08-13T17:27:21.267Z',
      sessionId: 'harness-1',
      cwd,
      gitBranch: 'main',
      message: {
        role: 'assistant',
        model: 'claude-opus-5',
        content: [
          { type: 'text', text: 'Reading the upload path.' },
          {
            type: 'tool_use',
            id: 't1',
            name: 'Read',
            input: { file_path: `${cwd}/src/upload.ts` },
          },
        ],
      },
    },
  ];
  writeFileSync(target, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
}

describe('Xirp adapter against captured payload shapes', () => {
  it('reads the single-manifest shape returned when an id is passed', () => {
    const transcript = join(tempDir('wctx-harness-'), 'session.jsonl');
    const cwd = '/repos/demo-repo';
    writeHarnessTranscript(transcript, cwd);

    // Point the fixture's currentPath at our temp transcript.
    const byId = JSON.parse(JSON.stringify(FIXTURE.byId)) as {
      manifest: { currentPath: string };
    };
    byId.manifest.currentPath = transcript;

    const adapter = new XirpAdapter({
      squabPath: fakeSquab({
        [`--session-history ${SESSION_ID}`]: byId,
        [`session-parse ${SESSION_ID}`]: {
          schema: 'squab.session-parsed/v1',
          sessionId: 'harness-1',
          agent: 'claude',
          model: 'claude-opus-5',
          messages: [],
        },
      }),
    });

    const session = adapter.load(SESSION_ID);

    expect(session.source).toBe('xirp');
    // The Xirp session id is kept, not the harness's: it survives harness moves and forks.
    expect(session.externalId).toBe(SESSION_ID);
    // The regression: these were all undefined when only the list shape was handled.
    expect(session.cwd).toBe(cwd);
    expect(session.repositoryPath).toBe(cwd);
    expect(session.branch).toBe('main');
    expect(session.title).toBe('Investigate the upload path');
    expect(session.model).toBe('claude-opus-5');
    expect(session.messages.length).toBeGreaterThan(0);

    const xirp = session.metadata.xirp as Record<string, unknown>;
    expect(xirp.parsedVia).toBe('harness-transcript');
    expect(xirp.harnessAgent).toBe('claude');
    expect(xirp.historyLength).toBe(1);
  });

  it('falls back to the list shape when a by-id lookup yields nothing', () => {
    const transcript = join(tempDir('wctx-harness-'), 'session.jsonl');
    writeHarnessTranscript(transcript, '/repos/demo-repo');

    const list = JSON.parse(JSON.stringify(FIXTURE.list)) as {
      manifests: Array<{ sessionId: string; currentPath: string }>;
    };
    const first = list.manifests[0];
    expect(first, 'captured list fixture must contain a manifest').toBeDefined();
    if (first !== undefined) {
      first.sessionId = SESSION_ID;
      first.currentPath = transcript;
    }

    const adapter = new XirpAdapter({
      squabPath: fakeSquab({
        // The by-id call returns a payload with no matching manifest…
        [`--session-history ${SESSION_ID}`]: {
          schema: 'squab.session-history/v2',
          kind: 'list',
          manifests: [],
        },
        // …so the adapter must fall back to the unfiltered list.
        '--session-history': list,
        [`session-parse ${SESSION_ID}`]: {
          schema: 'squab.session-parsed/v1',
          sessionId: 'harness-1',
          messages: [],
        },
      }),
    });

    const session = adapter.load(SESSION_ID);
    expect(session.cwd).toBe('/repos/demo-repo');
    expect((session.metadata.xirp as Record<string, unknown>).parsedVia).toBe('harness-transcript');
  });

  it('rejects an unknown session-history schema instead of guessing', () => {
    const adapter = new XirpAdapter({
      squabPath: fakeSquab({
        [`--session-history ${SESSION_ID}`]: {
          schema: 'squab.session-history/v3',
          kind: 'manifest',
          manifest: { sessionId: SESSION_ID },
        },
      }),
    });
    expect(() => adapter.load(SESSION_ID)).toThrow(/expects schema squab.session-history\/v2/);
  });

  it('rejects an unknown manifest schema instead of guessing', () => {
    const adapter = new XirpAdapter({
      squabPath: fakeSquab({
        [`--session-history ${SESSION_ID}`]: {
          schema: 'squab.session-history/v2',
          kind: 'manifest',
          manifest: { schema: 'squab.session-manifest/v3', sessionId: SESSION_ID },
        },
      }),
    });
    expect(() => adapter.load(SESSION_ID)).toThrow(/expects schema squab.session-manifest\/v2/);
  });

  it('rejects an unknown session-parsed schema instead of guessing', () => {
    const adapter = new XirpAdapter({
      squabPath: fakeSquab({
        [`--session-history ${SESSION_ID}`]: {
          schema: 'squab.session-history/v2',
          kind: 'manifest',
          manifest: { schema: 'squab.session-manifest/v2', sessionId: SESSION_ID },
        },
        [`session-parse ${SESSION_ID}`]: { schema: 'squab.session-parsed/v2', messages: [] },
      }),
    });
    expect(() => adapter.load(SESSION_ID)).toThrow(/expects schema squab.session-parsed\/v1/);
  });

  it('normalizes the ParsedSession payload when no harness transcript is available', () => {
    // The path for harnesses whose native format we have not implemented (codex, gemini).
    const adapter = new XirpAdapter({
      squabPath: fakeSquab({
        [`--session-history ${SESSION_ID}`]: {
          schema: 'squab.session-history/v2',
          kind: 'manifest',
          manifest: {
            schema: 'squab.session-manifest/v2',
            sessionId: SESSION_ID,
            cwd: '/repos/demo-repo',
            currentAgent: 'codex',
            currentPath: '/nonexistent/codex-session.log',
          },
        },
        [`session-parse ${SESSION_ID}`]: {
          schema: 'squab.session-parsed/v1',
          sessionId: 'codex-1',
          agent: 'codex',
          model: 'some-model',
          messages: [
            {
              id: 'm1',
              ts: '2026-08-13T10:00:00.000Z',
              role: 'user',
              type: 'message',
              text: 'why?',
            },
            {
              id: 'm2',
              ts: '2026-08-13T10:00:05.000Z',
              role: 'assistant',
              type: 'tool_use',
              text: 'Read(...)',
              raw: {
                name: 'Read',
                input: { file_path: 'src/a.ts' },
                cwd: '/repos/demo-repo',
                gitBranch: 'trunk',
              },
            },
          ],
        },
      }),
    });

    const session = adapter.load(SESSION_ID);
    expect(session.agent).toBe('codex');
    expect((session.metadata.xirp as Record<string, unknown>).parsedVia).toBe(
      'squab-session-parse',
    );
    // cwd comes from the manifest; the ParsedSession tool_use `raw` also carries it.
    expect(session.cwd).toBe('/repos/demo-repo');
    expect(session.branch).toBe('trunk');
    expect(session.events[0]).toMatchObject({ type: 'file_read', filePath: 'src/a.ts' });
  });

  it('degrades to unavailable rather than throwing when the CLI is missing', () => {
    const adapter = new XirpAdapter({ squabPath: '/nonexistent/squab.js' });
    expect(adapter.availability().available).toBe(false);
    expect(adapter.discover()).toEqual([]);
  });

  it('reports unavailable when the CLI returns an unparseable payload', () => {
    const adapter = new XirpAdapter({
      squabPath: fakeSquab({ '--session-history': { unexpected: true } }),
    });
    const availability = adapter.availability();
    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(/unrecognized/i);
  });
});
