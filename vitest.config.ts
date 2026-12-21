import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Task workspaces and local run data hold other projects' code and tests.
    exclude: [...configDefaults.exclude, '.devos-workspaces/**', '.devos-data/**', '.devos-agent-state/**', 'frontend/.next/**'],
  },
});
