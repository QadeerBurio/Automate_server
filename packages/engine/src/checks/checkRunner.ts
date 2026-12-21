import { evaluateCommand, type CheckName, type CheckResult, type ProjectExecutionConfig } from '@devos/shared';
import { runShell, tail } from '../process/run.js';
import { sanitizedEnv } from '../providers/toolGuard.js';

const ORDER: { name: CheckName; key: keyof ProjectExecutionConfig }[] = [
  { name: 'lint', key: 'lintCommand' },
  { name: 'typecheck', key: 'typecheckCommand' },
  { name: 'test', key: 'testCommand' },
  { name: 'build', key: 'buildCommand' },
];

/**
 * Runs the project's configured quality checks (spec §4.4 / §6 step 5).
 * A check without a configured command is `skipped` — it is never counted as passed.
 */
export async function runCheck(
  name: CheckName,
  command: string | undefined,
  cwd: string,
  opts: { timeoutMs: number; signal?: AbortSignal; onOutput?: (s: string) => void; extraEnv?: Record<string, string> },
): Promise<CheckResult> {
  if (!command?.trim()) return { name, command: '', status: 'skipped', exitCode: null, durationMs: 0, outputTail: 'No command configured' };
  const verdict = evaluateCommand(command);
  if (verdict.decision !== 'allow') {
    return { name, command, status: 'failed', exitCode: null, durationMs: 0, outputTail: `Command refused by policy: ${'reason' in verdict ? verdict.reason : ''}` };
  }
  const res = await runShell(command, { cwd, timeoutMs: opts.timeoutMs, signal: opts.signal, env: { ...sanitizedEnv(), ...opts.extraEnv }, onOutput: opts.onOutput });
  const output = `${res.stdout}\n${res.stderr}`.trim();
  return {
    name,
    command,
    status: res.timedOut ? 'timeout' : res.exitCode === 0 ? 'passed' : 'failed',
    exitCode: res.exitCode,
    durationMs: res.durationMs,
    outputTail: tail(output, 6000),
  };
}

export async function runInstall(config: ProjectExecutionConfig, cwd: string, signal?: AbortSignal, extraEnv?: Record<string, string>): Promise<CheckResult> {
  return runCheck('install', config.installCommand, cwd, { timeoutMs: Math.max(config.commandTimeoutMs, 600_000), signal, extraEnv });
}

/** Run lint, typecheck, test, build in order; stops at the first failure to save time. */
export async function runAllChecks(
  config: ProjectExecutionConfig,
  cwd: string,
  opts: { signal?: AbortSignal; onResult?: (r: CheckResult) => void; only?: CheckName[]; extraEnv?: Record<string, string> } = {},
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const { name, key } of ORDER) {
    if (opts.only && !opts.only.includes(name)) continue;
    if (opts.signal?.aborted) break;
    const r = await runCheck(name, config[key] as string | undefined, cwd, { timeoutMs: config.commandTimeoutMs, signal: opts.signal, extraEnv: opts.extraEnv });
    results.push(r);
    opts.onResult?.(r);
    if (r.status === 'failed' || r.status === 'timeout') break;
  }
  return results;
}

export function checksPassed(results: CheckResult[]): boolean {
  return results.every((r) => r.status === 'passed' || r.status === 'skipped') && results.some((r) => r.status === 'passed');
}

export function failedChecks(results: CheckResult[]): CheckResult[] {
  return results.filter((r) => r.status === 'failed' || r.status === 'timeout');
}
