import { defineConfig } from 'vitest/config';

const isBench =
  process.env.npm_lifecycle_event === 'bench' ||
  process.argv.some((arg) => arg.includes('benchmark.test'));

export default defineConfig({
  test: {
    exclude: isBench
      ? ['**/node_modules/**', '**/dist/**', '**/release/**']
      : ['**/node_modules/**', '**/dist/**', '**/release/**', '**/test/benchmark.test.ts'],
  },
});
