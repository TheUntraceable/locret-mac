import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // GitHub's runners are several times slower. Five seconds is Vitest's own default.
    testTimeout: process.env.CI ? 30_000 : 5_000,
  },
});
