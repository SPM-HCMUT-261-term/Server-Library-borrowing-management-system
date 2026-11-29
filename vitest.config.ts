import { defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.spec.ts', 'src/**/*.test.ts'],
    // Setup and seed-fixture files match the glob but hold no test cases.
    exclude: ['src/setup.test.ts', 'src/**/*.seed.test.ts'],
    setupFiles: ['./src/setup.test.ts'],
    // Repository tests TRUNCATE and re-seed one shared test database, so files must not run concurrently.
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    }
  },
});