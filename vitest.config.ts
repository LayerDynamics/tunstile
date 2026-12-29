const isBench =
  process.env.npm_lifecycle_event === 'bench' ||
  process.argv.some((arg) => arg.includes('benchmark.test'));

export default {
  test: {
    exclude: isBench
      ? ['**/node_modules/**', '**/dist/**']
      : ['**/node_modules/**', '**/dist/**', '**/test/benchmark.test.ts'],
  },
};
