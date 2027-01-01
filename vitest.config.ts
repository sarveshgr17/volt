import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@volt/shared': resolve(import.meta.dirname, 'shared/src/index.ts'),
    },
  },
  test: {
    include: [
      'shared/src/**/*.test.ts',
      'server/src/**/*.test.ts',
      'server/scripts/**/*.test.ts',
      'client/src/**/*.test.ts',
    ],
    environment: 'node',
    // Bound concurrent PostgreSQL pools and PDF buffers on high-core hosts.
    maxWorkers: 4,
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
