# Research: Backstage / Spotify Portal catalog modelling

Research date: 2026-08-13
Sources:

- <https://backstage.io/docs/features/software-catalog/system-model/>
- <https://backstage.io/docs/features/software-catalog/well-known-relations/>
- <https://backstage.spotify.com/docs/portal/core-features-and-plugins/mcp/overview.md>

Backstage is used here as **design inspiration only**. It is not a runtime dependency, and no
Backstage instance is required.

## What we borrowed: the Component/System split

Backstage's model separates the unit of software from the unit of grouping:

- **Component** — an individual piece of software (service, website, library).
- **System** — "a collection of resources and components that exposes one or several public
  APIs", hiding its internal resources and private APIs from consumers.
- **Domain** — a group of related systems sharing terminology and business purpose.
- **API** — the explicit boundary between components.

The load-bearing idea for Workspace Evidence is the *boundary* argument: a system encapsulates
components so consumers can depend on a stable surface while implementations change
independently.

Mapped onto our domain:

| Backstage | Workspace Evidence | Why |
|---|---|---|
| Component | Repository | The unit an agent actually edits |
| System | Workspace | The unit of shared engineering context |
| Domain | (omitted) | No second grouping level needed at prototype scale |
| API | Relation of type `provides_api` / `consumes_api` | Kept as a relation, not a first-class entity |

We deliberately did **not** copy the full entity kind hierarchy. A repository is a directory with
a `.git`; inventing `Resource`, `Domain`, `User`, and `Group` entities would add schema without
changing retrieval quality.

## What we borrowed: directional, well-known relations

Backstage defines relations as directional pairs with named inverses — `ownedBy`/`ownerOf`,
`partOf`/`hasPart`, `dependsOn`/`dependencyOf`, `providesApi`/`apiProvidedBy`,
`consumesApi`/`apiConsumedBy`, `parentOf`/`childOf`, `memberOf`/`hasMember`. Querying either
side yields the corresponding direction.

Our implementation:

- One row per edge with `source`, `target`, and `type`, mirroring the requirements relation vocabulary
  (`uses`, `depends_on`, `calls`, `imports`, `consumes_api`, `provides_api`,
  `shares_schema_with`, `related`).
- Traversal is direction-aware but **not** direction-restricted for retrieval. If `docs-ui`
  *uses* `upload-sdk`, a session in `upload-sdk` still benefits from evidence discovered in `docs-ui` —
  the inverse edge (`used_by`) is what makes the demo work. Ranking records which direction was
  matched so the reason string can say "source repository is a direct dependency" vs "a direct
  consumer".
- Naming stays snake_case to match the requirements and the SQLite schema rather than adopting
  Backstage's camelCase relation names.

## What we borrowed from Portal's MCP model

Portal exposes plugin capabilities to agents as MCP "Actions" through a single endpoint
(`/api/mcp-actions/v1`) collected from an Actions Registry, rather than one MCP server per
plugin. Catalog, Soundcheck, and Scaffolder plugins contribute tools. Auth is static bearer
token or OAuth-based client-initiated metadata discovery.

Two takeaways:

1. **One server, small surface.** A single MCP entry point over the same service layer the CLI
   uses — no parallel business logic, no separate UI backend.
2. **Auth is out of scope.** Portal's bearer/OAuth model exists because Portal is a shared,
   networked product. Workspace Evidence is a local stdio server owned by one user, so the
   process boundary *is* the auth boundary. No tokens are introduced.

Not borrowed: the catalog UI, scaffolder, Soundcheck scorecards, plugin architecture, HTTP
transport, or anything requiring a hosted instance.

## Stretch: `catalog-info.yaml` import

Backstage descriptor files already encode much of our catalog. If a registered repository
contains `catalog-info.yaml`, we can derive:

```text
metadata.name        → repository name
metadata.description → repository description
spec.type            → repositoryType
spec.system          → workspace membership
spec.dependsOn       → relation type depends_on
spec.providesApis    → relation type provides_api
spec.consumesApis    → relation type consumes_api
```

This is behind the `CatalogProvider` interface (`LocalCatalogProvider` ships;
`BackstageCatalogProvider` is a documented placeholder) so it can be added without touching the
retrieval layer.

## Non-affiliation

Workspace Evidence is an independent open-source experiment inspired by public ideas from Xirp,
Spotify Portal, Backstage, and MCP. It is not affiliated with or endorsed by Spotify.
