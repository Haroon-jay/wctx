import { MIGRATION_001 } from './001-initial.js';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Migrations are TypeScript modules rather than `.sql` assets so `pnpm build` needs no
 * asset-copying step and `tsx`, the compiled CLI, and Vitest all load identical SQL.
 */
export const MIGRATIONS: Migration[] = [MIGRATION_001];

export const LATEST_VERSION: number = MIGRATIONS.reduce(
  (max, migration) => Math.max(max, migration.version),
  0,
);
