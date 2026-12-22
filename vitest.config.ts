import { defineConfig } from 'vitest/config'

/** Shared defaults; each package's own vitest.config.ts merges this. Kept light: forks, few workers. */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    maxWorkers: 2,
    testTimeout: 15_000,
  },
})
