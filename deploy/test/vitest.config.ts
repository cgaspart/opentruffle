import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Deploy tests that need the TypeScript contracts (engine flags vs.
 * packages/shared/src/config.ts, the generated opentruffle.toml vs. OtConfig).
 * Run with: pnpm exec vitest run --config deploy/test/vitest.config.ts
 * (deploy/test/run.sh flags does this; CI runs it in .github/workflows/images.yml).
 */
const here = fileURLToPath(new URL('.', import.meta.url));
const packagesDir = fileURLToPath(new URL('../../packages', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [{ find: /^@opentruffle\/([a-z0-9-]+)$/, replacement: `${packagesDir}/$1/src/index.ts` }],
  },
  test: {
    name: 'deploy',
    root: here,
    include: ['**/*.test.ts'],
    environment: 'node',
  },
});
