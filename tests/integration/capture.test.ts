import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ambientSessionReference, captureSession } from '../../src/sessions/capture.js';
import { listSessions } from '../../src/sessions/store.js';
import { listEvidence } from '../../src/evidence/store.js';
import { callTool } from '../../src/mcp/tools.js';
import { paths } from '../../src/config/index.js';
import { renderFixture } from '../helpers/fixtures.js';
import { buildDemoWorkspace, type DemoWorkspace } from '../helpers/workspace.js';

/**
 * One-step capture.
 *
 * The behaviour that matters: a caller only ever knows *its own* session id — a harness or
 * orchestrator id, usually not imported yet — never our internal one. Capture has to accept whatever
 * the caller has, import if needed, and be safe to call repeatedly within one session.
 */
describe('capture', () => {
  let demo: DemoWorkspace;
  const db = () => demo.env.context.db;
  const base = () => ({ paths: paths(demo.env.dataDir), config: demo.config() });

  beforeEach(async () => {
    demo = await buildDemoWorkspace();
  });

  afterEach(() => {
    demo.cleanup();
    delete process.env.WCTX_SESSION_ID;
  });

  it('records evidence against an already-stored session without re-importing it', () => {
    const before = listSessions(db()).length;

    const result = captureSession(db(), {
      ...base(),
      reference: demo.session.id,
      evidence: {
        summary: 'Follow-up work on the upload path.',
        findings: [
          {
            title: 'The retry needs a fresh session id',
            body: 'The storage service invalidates the id on 419, so a retry must create one.',
            repository: 'storage-api-demo',
          },
        ],
      },
    });

    expect(result.imported).toBe(false);
    expect(result.session.id).toBe(demo.session.id);
    expect(result.created).toHaveLength(1);
    expect(listSessions(db())).toHaveLength(before);
  });

  it('accepts a source-native external id and reuses the stored session', () => {
    // The fixture session's external id — what a caller would actually have on hand.
    const result = captureSession(db(), {
      ...base(),
      reference: 'demo-session-a',
      evidence: { summary: 'Captured by external id.', findings: [] },
    });
    expect(result.imported).toBe(false);
    expect(result.session.id).toBe(demo.session.id);
  });

  it('imports on demand when the reference has never been stored', () => {
    // A distinct external id and title, so this is genuinely new content. Re-using the demo
    // session's exact bytes would exercise the *already-stored* path instead (covered below).
    const transcript = renderFixture('session-hostile.jsonl', { __REPO_PATH__: demo.verifyUi });
    const result = captureSession(db(), {
      ...base(),
      reference: transcript,
      evidence: {
        summary: 'A session that had not been imported yet.',
        findings: [
          { title: 'Imported by capture', body: 'The reference was a path, not a stored id.' },
        ],
      },
    });

    expect(result.imported).toBe(true);
    expect(result.session.id).not.toBe(demo.session.id);
    expect(result.created).toHaveLength(1);
    // Provenance still resolved during the on-demand import.
    expect(result.session.primaryRepositorySlug).toBe('docs-ui-demo');
    expect(result.session.startCommit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('reuses an existing session when the same content is referenced another way', () => {
    // The demo session was imported from a path; referencing an identical rendering of it must
    // resolve to that session rather than failing as a duplicate. Capture's contract is "ensure
    // stored", so an existing copy satisfies it.
    const sameContent = renderFixture('session-a.jsonl', {
      __DOCS_UI_PATH__: demo.verifyUi,
      __UPLOAD_SDK_PATH__: demo.uploadSdk,
    });

    const result = captureSession(db(), {
      ...base(),
      reference: sameContent,
      evidence: {
        summary: 'Referenced the same transcript a second way.',
        findings: [
          { title: 'Resolved rather than duplicated', body: 'Same content, one session.' },
        ],
      },
    });

    expect(result.imported).toBe(false);
    expect(result.session.id).toBe(demo.session.id);
    expect(listSessions(db())).toHaveLength(1);
  });

  it('is safe to call repeatedly: one session, accumulating evidence', () => {
    for (const title of ['First finding', 'Second finding', 'Third finding']) {
      captureSession(db(), {
        ...base(),
        reference: demo.session.id,
        evidence: { summary: 'Iterating.', findings: [{ title, body: `${title} body text.` }] },
      });
    }

    expect(listSessions(db())).toHaveLength(1);
    const titles = listEvidence(db(), { sessionId: demo.session.id, limit: 50 }).map(
      (item) => item.title,
    );
    expect(titles).toContain('First finding');
    expect(titles).toContain('Third finding');
  });

  it('falls back to the ambient session id when no reference is given', () => {
    // WCTX_SESSION_ID is the explicit override and must win even inside a harness that advertises
    // its own CHIRP_SESSION_ID, so this passes whether or not the suite runs inside Xirp.
    process.env.WCTX_SESSION_ID = 'demo-session-a';
    expect(ambientSessionReference()).toBe('demo-session-a');

    const result = captureSession(db(), {
      ...base(),
      evidence: { summary: 'Captured with no reference at all.', findings: [] },
    });
    expect(result.reference).toBe('demo-session-a');
    expect(result.session.id).toBe(demo.session.id);
  });

  it('derives a factual summary when none is supplied', () => {
    // A bare `wctx capture` must leave something true behind rather than a placeholder — but it must
    // not invent a narrative from tool calls either.
    const result = captureSession(db(), {
      ...base(),
      reference: demo.session.id,
      evidence: { findings: [] },
    });

    expect(result.summary).toMatch(
      /read \d+ file\(s\)|ran \d+ command\(s\)|recorded no tool activity/,
    );
    expect(result.summary).toContain('docs-ui-demo');
    expect(result.summary).toMatch(/Recorded automatically from tool activity/);
    expect(result.summary).not.toMatch(/without a summary/);

    // Marked as machine-derived so a reader can tell it apart from an authored one.
    const stored = listEvidence(db(), { sessionId: demo.session.id, limit: 50 });
    expect(stored.length).toBeGreaterThan(0);
  });

  it('keeps an explicit summary exactly as given', () => {
    const summary = 'Traced the upload failure into the SDK and decided where the retry belongs.';
    const result = captureSession(db(), {
      ...base(),
      reference: demo.session.id,
      evidence: { summary, findings: [] },
    });
    expect(result.summary).toBe(summary);
  });

  it('explains itself when there is nothing to capture', () => {
    delete process.env.WCTX_SESSION_ID;
    delete process.env.CHIRP_SESSION_ID;
    expect(() =>
      captureSession(db(), { ...base(), evidence: { summary: 'x', findings: [] } }),
    ).toThrow(/No session to capture/);
  });

  it("lets the MCP write tool record findings using the caller's own session id", () => {
    // The end-to-end usability fix: an agent passes the id it knows, and never has to run an import.
    const result = callTool(demo.env.context, 'finalize_session', {
      sessionId: 'demo-session-a',
      summary: 'Recorded straight from the agent.',
      findings: [
        {
          title: 'Agents should not need to know internal ids',
          body: 'finalize_session resolves or imports whatever session reference the caller has.',
          repository: 'upload-sdk-demo',
        },
      ],
    });

    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('Recorded 1 evidence item');

    const stored = listEvidence(db(), { sessionId: demo.session.id, limit: 50 });
    const found = stored.find((item) => item.title.includes('internal ids'));
    expect(found?.extractor).toBe('mcp:finalize_session');
    expect(found?.repositorySlug).toBe('upload-sdk-demo');

    // And it is immediately retrievable, which is the whole point.
    const search = callTool(demo.env.context, 'search_session_evidence', {
      query: 'agents should not need internal ids',
      repository: 'upload-sdk-demo',
    });
    expect(search.text).toContain('internal ids');
  });

  it('reports a clear error when an unimported reference cannot be handled', () => {
    expect(() =>
      captureSession(db(), {
        ...base(),
        reference: 'not-an-id-or-a-path',
        evidence: { summary: 'x', findings: [] },
      }),
    ).toThrow(/Could not determine an adapter/);
  });
});
