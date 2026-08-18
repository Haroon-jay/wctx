import type { Context } from '../db/connection.js';
import { listRelations } from '../catalog/relations.js';
import {
  listRepositories,
  listWorkspacesForRepository,
  requireRepository,
} from '../catalog/repositories.js';
import { listWorkspaces, requireWorkspace, workspaceStats } from '../catalog/workspaces.js';
import { listEvidence, requireEvidence } from '../evidence/store.js';
import {
  listSessionRepositories,
  listSessions,
  requireSession,
  sessionActivity,
} from '../sessions/store.js';
import { toFullEvidence } from '../retrieval/format.js';

/**
 * MCP resources.
 *
 * Resources are addressable, cacheable reads — the right shape for "show me this entity" — whereas
 * tools are for questions with parameters. The URI scheme is the one from the requirements:
 *
 *   wctx://workspace/<slug>
 *   wctx://repository/<slug>
 *   wctx://session/<id>
 *   wctx://evidence/<id>
 *
 * Every resource returns JSON, because a resource read is a client-driven fetch and a client can
 * parse. The prose framing lives in the tools, which is where a model reads it.
 *
 * Resources deliberately never include a raw transcript: that requires the explicit opt-in on
 * `get_session_evidence`.
 */

export interface ResourceContent {
  uri: string;
  mimeType: string;
  text: string;
}

export interface ResourceDescriptor {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

/** Concrete resources that currently exist, for `resources/list`. */
export function listResources(context: Context): ResourceDescriptor[] {
  const { db } = context;
  const descriptors: ResourceDescriptor[] = [];

  for (const workspace of listWorkspaces(db)) {
    const stats = workspaceStats(db, workspace.id);
    descriptors.push({
      uri: `wctx://workspace/${workspace.slug}`,
      name: `Workspace: ${workspace.name}`,
      description:
        `${stats.repositories} repositories, ${stats.sessions} sessions, ${stats.evidence} evidence ` +
        `items (${stats.uncheckedEvidence} unchecked, ${stats.staleEvidence} known stale)` +
        (workspace.description === undefined ? '' : ` — ${workspace.description}`),
      mimeType: 'application/json',
    });
  }

  for (const repository of listRepositories(db)) {
    descriptors.push({
      uri: `wctx://repository/${repository.slug}`,
      name: `Repository: ${repository.slug}`,
      description: `${repository.repositoryType} at ${repository.path}`,
      mimeType: 'application/json',
    });
  }

  // Sessions and evidence are capped: a client listing resources should not receive thousands of
  // entries. Both remain readable by exact URI regardless of whether they are listed.
  for (const session of listSessions(db, { limit: 20 })) {
    descriptors.push({
      uri: `wctx://session/${session.id}`,
      name: `Session: ${session.title}`,
      description: `${session.source} · ${session.primaryRepositorySlug ?? 'unattributed'}`,
      mimeType: 'application/json',
    });
  }

  return descriptors;
}

export const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'wctx://workspace/{slug}',
    name: 'Workspace',
    description: 'A workspace with its repositories, relations, and counts.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'wctx://repository/{slug}',
    name: 'Repository',
    description: 'A repository with its workspaces, relations, and recent sessions.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'wctx://session/{id}',
    name: 'Session',
    description:
      'An imported session with its evidence and deterministic activity (no transcript).',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'wctx://evidence/{id}',
    name: 'Evidence',
    description: 'One evidence item with full provenance and freshness.',
    mimeType: 'application/json',
  },
] as const;

export class UnknownResourceError extends Error {
  constructor(uri: string) {
    super(
      `Unknown resource URI: ${uri}. Expected one of ` +
        RESOURCE_TEMPLATES.map((template) => template.uriTemplate).join(', '),
    );
    this.name = 'UnknownResourceError';
  }
}

export function readResource(context: Context, uri: string): ResourceContent {
  const { db } = context;
  const match = /^wctx:\/\/(workspace|repository|session|evidence)\/(.+)$/.exec(uri);
  if (match === null) throw new UnknownResourceError(uri);

  const [, kind, rawId] = match;
  const id = decodeURIComponent(rawId ?? '');
  const json = (value: unknown): ResourceContent => ({
    uri,
    mimeType: 'application/json',
    text: JSON.stringify(value, null, 2),
  });

  switch (kind) {
    case 'workspace': {
      const workspace = requireWorkspace(db, id);
      return json({
        workspace,
        stats: workspaceStats(db, workspace.id),
        repositories: listRepositories(db, { workspaceId: workspace.id }).map((repository) => ({
          slug: repository.slug,
          name: repository.name,
          type: repository.repositoryType,
          path: repository.path,
        })),
        relations: listRelations(db, { workspaceRef: workspace.slug }).map((relation) => ({
          source: relation.sourceSlug,
          type: relation.type,
          target: relation.targetSlug,
          evidence: relation.evidence,
        })),
        recentSessions: listSessions(db, { workspaceId: workspace.id, limit: 10 }).map(
          (session) => ({
            id: session.id,
            title: session.title,
            repository: session.primaryRepositorySlug,
            startedAt: session.startedAt,
          }),
        ),
      });
    }

    case 'repository': {
      const repository = requireRepository(db, id);
      return json({
        repository,
        workspaces: listWorkspacesForRepository(db, repository.id),
        relations: listRelations(db, { repositoryRef: repository.slug }).map((relation) => ({
          source: relation.sourceSlug,
          type: relation.type,
          target: relation.targetSlug,
        })),
        recentSessions: listSessions(db, { repositoryId: repository.id, limit: 10 }).map(
          (session) => ({
            id: session.id,
            title: session.title,
            source: session.source,
            startedAt: session.startedAt,
          }),
        ),
        evidenceCount: listEvidence(db, { repositoryId: repository.id, limit: 1000 }).length,
      });
    }

    case 'session': {
      const session = requireSession(db, id);
      return json({
        session: {
          id: session.id,
          externalId: session.externalId,
          source: session.source,
          title: session.title,
          summary: session.summary,
          repository: session.primaryRepositorySlug,
          workspace: session.workspaceSlug,
          agent: session.agent,
          model: session.model,
          branch: session.branch,
          startCommit: session.startCommit,
          startedAt: session.startedAt,
          endedAt: session.endedAt,
          status: session.status,
          messageCount: session.messageCount,
        },
        repositories: listSessionRepositories(db, session.id),
        activity: sessionActivity(db, session.id),
        evidence: listEvidence(db, { sessionId: session.id, limit: 50 }).map((item) =>
          toFullEvidence(item),
        ),
        note: 'The raw transcript is not included. Use the get_session_evidence tool with includeTranscript: true.',
      });
    }

    case 'evidence': {
      return json(toFullEvidence(requireEvidence(db, id)));
    }

    default:
      throw new UnknownResourceError(uri);
  }
}
