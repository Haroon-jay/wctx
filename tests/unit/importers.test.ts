import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GenericJsonlAdapter } from '../../src/importers/generic-jsonl.js';
import { ClaudeCodeAdapter } from '../../src/importers/claude-code.js';
import { XirpAdapter } from '../../src/importers/xirp.js';
import { createAdapters, detectAdapter } from '../../src/importers/registry.js';
import {
  classifyTool,
  deriveEvents,
  deriveTitle,
  summarizeActivity,
} from '../../src/sessions/normalize.js';
import { redact, DEFAULT_PATTERNS } from '../../src/security/redaction.js';
import { renderFixture } from '../helpers/fixtures.js';
import { tempDir } from '../helpers/temp.js';

describe('generic JSONL adapter', () => {
  const adapter = new GenericJsonlAdapter();

  it('normalizes a header-plus-messages transcript', () => {
    const path = renderFixture('session-a.jsonl', {
      __DOCS_UI_PATH__: '/repos/docs-ui-demo',
      __UPLOAD_SDK_PATH__: '/repos/upload-sdk-demo',
    });
    const session = adapter.load(path);

    expect(session.source).toBe('generic-jsonl');
    expect(session.externalId).toBe('demo-session-a');
    expect(session.title).toBe('Document upload fails with session expired');
    expect(session.cwd).toBe('/repos/docs-ui-demo');
    expect(session.branch).toBe('main');
    expect(session.startedAt).toBe('2026-08-10T09:12:00.000Z');
    expect(session.messages.length).toBeGreaterThan(10);
    expect(session.metadata.fixture).toBe(true);
  });

  it('derives events with paths across two repositories', () => {
    const path = renderFixture('session-a.jsonl', {
      __DOCS_UI_PATH__: '/repos/docs-ui-demo',
      __UPLOAD_SDK_PATH__: '/repos/upload-sdk-demo',
    });
    const session = adapter.load(path);

    const paths = session.events.map((event) => event.filePath).filter(Boolean);
    expect(paths).toContain('/repos/docs-ui-demo/src/hooks/useUpload.ts');
    expect(paths).toContain('/repos/upload-sdk-demo/src/upload/uploadDocument.ts');

    const types = session.events.map((event) => event.type);
    expect(types).toContain('file_read');
    expect(types).toContain('search');
    expect(types).toContain('command');
    // The failing test run must be recorded as an error event.
    expect(types).toContain('error');
  });

  it('preserves an external session id and rejects invalid records without failing the import', () => {
    const path = renderFixture('malformed.jsonl', {});
    const session = adapter.load(path);

    expect(session.externalId).toBe('malformed-fixture');
    // Three well-formed messages survive; the unparseable and invalid ones are dropped.
    expect(session.messages).toHaveLength(3);
    expect(session.messages.map((message) => message.text)).toEqual([
      'first message is fine',
      'role is the wrong type',
      'third message is fine',
    ]);
    // An unparseable timestamp is discarded rather than stored as garbage.
    expect(session.messages[2]?.timestamp).toBeUndefined();
  });

  it('accepts a single JSON document with a messages array', () => {
    const dir = tempDir('wctx-doc-');
    const path = join(dir, 'doc.json');
    writeFileSync(
      path,
      JSON.stringify({
        session: { id: 'doc-1', title: 'Document form', cwd: '/repos/x', agent: 'codex' },
        messages: [
          { role: 'user', content: 'why does upload fail?' },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'checking' }],
          },
          { role: 'assistant', tool: 'read_file', input: { path: 'src/a.ts' } },
        ],
      }),
      'utf8',
    );

    const session = adapter.load(path);
    expect(session.externalId).toBe('doc-1');
    expect(session.agent).toBe('codex');
    expect(session.messages.map((message) => message.text)).toEqual([
      'why does upload fail?',
      'checking',
      undefined,
    ]);
    expect(session.events[0]).toMatchObject({ type: 'file_read', filePath: 'src/a.ts' });
  });

  it('accepts bare message lines with no header', () => {
    const dir = tempDir('wctx-bare-');
    const path = join(dir, 'bare.jsonl');
    writeFileSync(
      path,
      `${JSON.stringify({ role: 'user', text: 'hello' })}\n${JSON.stringify({ role: 'assistant', text: 'hi' })}\n`,
      'utf8',
    );
    const session = adapter.load(path);
    expect(session.externalId).toBeUndefined();
    expect(session.title).toBe('hello');
    expect(session.messages).toHaveLength(2);
  });

  it('fails clearly on an empty file, a missing file, and a file with no valid messages', () => {
    const dir = tempDir('wctx-bad-');
    const empty = join(dir, 'empty.jsonl');
    writeFileSync(empty, '   \n', 'utf8');
    expect(() => adapter.load(empty)).toThrow(/empty/i);

    expect(() => adapter.load(join(dir, 'missing.jsonl'))).toThrow(/not found/i);

    const garbage = join(dir, 'garbage.jsonl');
    writeFileSync(garbage, 'not json\nalso not json\n', 'utf8');
    expect(() => adapter.load(garbage)).toThrow(/No parseable JSON/i);
  });

  it('claims only transcript-shaped references', () => {
    const path = renderFixture('malformed.jsonl', {});
    expect(adapter.canHandle(path)).toBe(true);
    expect(adapter.canHandle('/does/not/exist.jsonl')).toBe(false);
    expect(adapter.canHandle('9ea5a53d-efbc-4c9f-a27f-1c99e19b4b96')).toBe(false);
  });
});

/** A transcript in the shape verified against Claude Code 2.1.231. */
function writeClaudeTranscript(dir: string, cwd: string): string {
  const path = join(dir, 'abc12345-0000-4000-8000-000000000000.jsonl');
  const records = [
    { type: 'mode', mode: 'default', sessionId: 'abc12345' },
    { type: 'ai-title', aiTitle: 'Investigate upload retry', sessionId: 'abc12345' },
    {
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-08-10T09:00:00.000Z',
      sessionId: 'abc12345',
      cwd,
      gitBranch: 'main',
      version: '2.1.231',
      message: { role: 'user', content: 'why does the upload fail?' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: '2026-08-10T09:00:05.000Z',
      sessionId: 'abc12345',
      cwd,
      gitBranch: 'main',
      message: {
        role: 'assistant',
        model: 'claude-opus-5',
        content: [
          { type: 'text', text: 'Let me read the upload path.' },
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'Read',
            input: { file_path: `${cwd}/src/upload.ts` },
          },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'u2',
      timestamp: '2026-08-10T09:00:06.000Z',
      sessionId: 'abc12345',
      cwd,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file contents' }],
      },
    },
    {
      type: 'assistant',
      uuid: 'a2',
      timestamp: '2026-08-10T09:00:20.000Z',
      sessionId: 'abc12345',
      cwd,
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'pnpm test' } },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'u3',
      timestamp: '2026-08-10T09:00:40.000Z',
      sessionId: 'abc12345',
      cwd,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'boom', is_error: true }],
      },
    },
    {
      // Sidechain (subagent) traffic must not be imported.
      type: 'assistant',
      uuid: 'sc1',
      isSidechain: true,
      timestamp: '2026-08-10T09:00:50.000Z',
      sessionId: 'abc12345',
      cwd,
      message: { role: 'assistant', content: [{ type: 'text', text: 'subagent chatter' }] },
    },
  ];
  writeFileSync(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
  return path;
}

describe('Claude Code adapter', () => {
  const adapter = new ClaudeCodeAdapter();

  it('normalizes tool_use / tool_result pairs, branch, model, and title', () => {
    const dir = tempDir('wctx-claude-');
    const path = writeClaudeTranscript(dir, '/repos/upload-sdk-demo');
    const session = adapter.load(path);

    expect(session.source).toBe('claude-code');
    expect(session.title).toBe('Investigate upload retry');
    expect(session.externalId).toBe('abc12345');
    expect(session.cwd).toBe('/repos/upload-sdk-demo');
    expect(session.branch).toBe('main');
    expect(session.model).toBe('claude-opus-5');
    expect(session.metadata.claudeCodeVersion).toBe('2.1.231');

    expect(session.messages.map((message) => message.text)).not.toContain('subagent chatter');
    expect(session.metadata.skippedSidechainRecords).toBe(1);

    const read = session.events.find((event) => event.type === 'file_read');
    expect(read).toMatchObject({
      toolName: 'Read',
      filePath: '/repos/upload-sdk-demo/src/upload.ts',
    });

    const command = session.events.find((event) => event.type === 'command');
    expect(command).toMatchObject({ toolName: 'Bash', detail: 'pnpm test' });

    // A failed tool_result becomes an error event attributed to the tool that failed.
    const error = session.events.find((event) => event.type === 'error');
    expect(error).toMatchObject({ toolName: 'Bash' });
    expect(session.startedAt).toBe('2026-08-10T09:00:00.000Z');
    expect(session.endedAt).toBe('2026-08-10T09:00:50.000Z');
  });

  it('honours a repository path override', () => {
    const dir = tempDir('wctx-claude-');
    const path = writeClaudeTranscript(dir, '/repos/upload-sdk-demo');
    const session = adapter.load(path, { repositoryPath: '/elsewhere/checkout' });
    expect(session.repositoryPath).toBe('/elsewhere/checkout');
    // cwd still reflects what the transcript recorded.
    expect(session.cwd).toBe('/repos/upload-sdk-demo');
  });

  it('reports availability without throwing', () => {
    const availability = adapter.availability();
    expect(typeof availability.available).toBe('boolean');
    expect(availability.detail.length).toBeGreaterThan(0);
  });
});

describe('Xirp adapter', () => {
  it('reports availability without throwing and never claims a file path', () => {
    const adapter = new XirpAdapter({ squabPath: '/nonexistent/squab.js' });
    const availability = adapter.availability();
    expect(availability.available).toBe(false);
    expect(availability.detail).toMatch(/not found/i);
    expect(availability.hint).toBeDefined();

    // Discovery degrades to empty rather than throwing when Xirp is absent.
    expect(adapter.discover()).toEqual([]);
    expect(() => adapter.load('11111111-2222-4333-8444-555555555555')).toThrow(/not found/i);
  });

  it('claims UUID references only', () => {
    const adapter = new XirpAdapter({ squabPath: '/nonexistent/squab.js' });
    expect(adapter.canHandle('fb9fb41f-b87f-4d8b-85c6-bfa187d98a47')).toBe(true);
    expect(adapter.canHandle('/tmp/session.jsonl')).toBe(false);
    expect(adapter.canHandle('not-a-uuid')).toBe(false);
  });
});

describe('adapter registry', () => {
  it('exposes the documented fallback chain, most specific first', () => {
    expect(createAdapters().map((adapter) => adapter.id)).toEqual([
      'xirp',
      'claude-code',
      'generic-jsonl',
    ]);
  });

  it('detects the adapter for a reference', () => {
    const path = renderFixture('malformed.jsonl', {});
    expect(detectAdapter(path).id).toBe('generic-jsonl');
    expect(detectAdapter('fb9fb41f-b87f-4d8b-85c6-bfa187d98a47').id).toBe('xirp');
    expect(() => detectAdapter('something-else')).toThrow(/Could not determine an adapter/);
  });
});

describe('deterministic extraction', () => {
  it('classifies tool names across naming conventions', () => {
    expect(classifyTool('Read')).toBe('file_read');
    expect(classifyTool('read_file')).toBe('file_read');
    expect(classifyTool('Write')).toBe('file_write');
    expect(classifyTool('MultiEdit')).toBe('file_edit');
    expect(classifyTool('str_replace_editor')).toBe('file_edit');
    expect(classifyTool('Bash')).toBe('command');
    expect(classifyTool('run_command')).toBe('command');
    expect(classifyTool('Grep')).toBe('search');
    expect(classifyTool('codebase_search')).toBe('search');
    expect(classifyTool('SomethingNovel')).toBe('other');
    expect(classifyTool(undefined)).toBe('other');
  });

  it('derives events from messages, including error events', () => {
    const events = deriveEvents(
      [
        { id: '1', role: 'assistant', toolName: 'Read', toolInput: { file_path: 'a.ts' } },
        { id: '2', role: 'assistant', toolName: 'Bash', toolInput: { command: 'ls -la' } },
        { id: '3', role: 'tool', toolName: 'Bash', isError: true, toolOutput: 'command failed' },
        { id: '4', role: 'user', text: 'no tool here' },
      ],
      '/repos/demo',
    );

    // The Bash tool_result contributes only an error event, not a second 'command'.
    expect(events.map((event) => event.type)).toEqual(['file_read', 'command', 'error']);
    expect(events[0]).toMatchObject({ filePath: 'a.ts', repositoryPath: '/repos/demo' });
    expect(events[1]?.detail).toBe('ls -la');
    expect(events[2]).toMatchObject({ toolName: 'Bash', detail: 'command failed' });
  });

  it('summarizes activity', () => {
    const activity = summarizeActivity([
      { type: 'file_read', filePath: 'a.ts' },
      { type: 'file_read', filePath: 'a.ts' },
      { type: 'file_edit', filePath: 'b.ts' },
      { type: 'command', detail: 'pnpm test' },
      { type: 'error', detail: 'boom' },
    ]);
    expect(activity.filesRead).toEqual(['a.ts']);
    expect(activity.filesEdited).toEqual(['b.ts']);
    expect(activity.commands).toEqual(['pnpm test']);
    expect(activity.errors).toBe(1);
    expect(activity.allPaths).toEqual(['a.ts', 'b.ts']);
  });

  it('derives a title from the first user message when the source has none', () => {
    expect(deriveTitle(undefined, [{ id: '1', role: 'assistant', text: 'hi' }], 'fallback')).toBe(
      'fallback',
    );
    expect(
      deriveTitle(
        undefined,
        [{ id: '1', role: 'user', text: 'why does upload fail?' }],
        'fallback',
      ),
    ).toBe('why does upload fail?');
    expect(deriveTitle('  ', [{ id: '1', role: 'user', text: 'used' }], 'fallback')).toBe('used');
  });
});

describe('secret redaction', () => {
  it('redacts the documented pattern families', () => {
    const source = [
      'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE',
      'aws_secret_access_key = wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY1',
      'GITHUB_TOKEN=ghp_EXAMPLENOTAREALTOKENabcdefghij',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      'password = "correct-horse-battery"',
      'postgres://admin:hunter2@db.internal:5432/app',
      'OPENAI_API_KEY=sk-proj-EXAMPLENOTAREALKEYabcdefghij',
      'slack=xoxb-EXAMPLE-NOT-A-REAL-TOKEN',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const result = redact(source);

    expect(result.text).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(result.text).not.toContain('wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY1');
    expect(result.text).not.toContain('ghp_EXAMPLENOTAREALTOKENabcdefghij');
    expect(result.text).not.toContain('correct-horse-battery');
    expect(result.text).not.toContain('hunter2');
    expect(result.text).not.toContain('xoxb-EXAMPLE-NOT-A-REAL-TOKEN');
    expect(result.text).not.toContain('MIIBOgIBAAJBAK');
    expect(result.text).toMatch(/\[REDACTED:/);
    expect(result.total).toBeGreaterThanOrEqual(8);

    // The surrounding structure survives, so a redacted transcript is still readable.
    expect(result.text).toContain('AWS_ACCESS_KEY_ID=');
    expect(result.text).toContain('postgres://admin:');
  });

  it('leaves ordinary text alone', () => {
    const source = 'uploadDocument returns session-expired without retrying (status 419)';
    expect(redact(source).text).toBe(source);
    expect(redact(source).total).toBe(0);
  });

  it('can be disabled and accepts extra patterns', () => {
    const source = 'token=AKIAIOSFODNN7EXAMPLE internal-code-name=BLUEBIRD';
    expect(redact(source, { enabled: false }).text).toBe(source);

    const custom = redact(source, { extraPatterns: ['BLUEBIRD'] });
    expect(custom.text).not.toContain('BLUEBIRD');
    expect(custom.counts['custom-1']).toBe(1);
  });

  it('ignores an invalid custom pattern instead of failing the import', () => {
    expect(() => redact('text', { extraPatterns: ['([unclosed'] })).not.toThrow();
  });

  it('has unique pattern names', () => {
    const names = DEFAULT_PATTERNS.map((pattern) => pattern.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
