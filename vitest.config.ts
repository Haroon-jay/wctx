import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Each integration test builds its own temporary data directory, so tests are
    // isolated but must not race on the same SQLite file.
    pool: 'forks',
    testTimeout: 30_000,
    // Integration hooks build three real git repositories and import a session; the 10s default
    // hook timeout is not enough for that under parallel load.
    hookTimeout: 60_000,
  },
});
