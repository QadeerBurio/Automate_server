import fs from 'node:fs/promises';
import path from 'node:path';
import type { ProjectExecutionConfig } from '@devos/shared';

/**
 * Fill in check commands the project did not configure, from package.json
 * scripts (spec §4.4 "Detect available test frameworks"). Explicit project
 * configuration always wins. Returns the effective config and what was detected.
 */
export async function detectChecks(
  cwd: string,
  config: ProjectExecutionConfig,
): Promise<{ config: ProjectExecutionConfig; detected: string[] }> {
  const detected: string[] = [];
  const pkgRaw = await fs.readFile(path.join(cwd, 'package.json'), 'utf8').catch(() => null);
  if (!pkgRaw) return { config, detected };
  let scripts: Record<string, string> = {};
  try {
    scripts = (JSON.parse(pkgRaw) as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {
    return { config, detected };
  }
  const has = (name: string) => typeof scripts[name] === 'string' && !/no test specified/i.test(scripts[name]);
  const exists = (f: string) => fs.stat(path.join(cwd, f)).then(() => true).catch(() => false);
  const pm = (await exists('pnpm-lock.yaml')) ? 'pnpm' : (await exists('yarn.lock')) ? 'yarn' : 'npm';
  const run = (s: string) => (pm === 'npm' ? `npm run ${s}` : `${pm} ${s}`);

  const next = { ...config };
  if (!next.installCommand && !(await exists('node_modules'))) {
    next.installCommand = pm === 'npm' ? ((await exists('package-lock.json')) ? 'npm ci' : 'npm install --no-package-lock') : `${pm} install --frozen-lockfile`;
    detected.push(`install: ${next.installCommand}`);
  }
  if (!next.lintCommand && has('lint')) {
    next.lintCommand = run('lint');
    detected.push(`lint: ${next.lintCommand}`);
  }
  if (!next.typecheckCommand) {
    const s = ['typecheck', 'type-check', 'tsc'].find(has);
    if (s) {
      next.typecheckCommand = run(s);
      detected.push(`typecheck: ${next.typecheckCommand}`);
    }
  }
  if (!next.testCommand && has('test')) {
    next.testCommand = pm === 'npm' ? 'npm test' : `${pm} test`;
    detected.push(`test: ${next.testCommand}`);
  }
  if (!next.buildCommand && has('build')) {
    next.buildCommand = run('build');
    detected.push(`build: ${next.buildCommand}`);
  }
  return { config: next, detected };
}
