import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Workspace test config. Vitest ≥4 removed `vitest.workspace.ts`; projects are
 * declared here instead (one per package under packages/*). Workspace packages
 * resolve to their TypeScript sources so `pnpm test` does not need a build.
 */
const root = fileURLToPath(new URL('.', import.meta.url));
const packagesDir = `${root}packages`;
const packages = readdirSync(packagesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(`${packagesDir}/${d.name}/package.json`))
  .map((d) => d.name);

export default defineConfig({
  resolve: {
    alias: [{ find: /^@opentruffle\/([a-z0-9-]+)$/, replacement: `${packagesDir}/$1/src/index.ts` }],
  },
  test: {
    passWithNoTests: true,
    projects: packages.map((name) => ({
      extends: true,
      test: {
        name,
        root: `${packagesDir}/${name}`,
        include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
        environment: 'node',
      },
    })),
  },
});
