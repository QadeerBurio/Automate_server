import { runFile, type RunResult } from '../process/run.js';

export class GitError extends Error {
  constructor(
    message: string,
    public readonly result: RunResult,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

export interface GitOptions {
  cwd: string;
  /** HTTPS token for GitHub; sent as an extra header, never written into the remote URL or config. */
  token?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Redact anything that looks like a credential from git output before it is logged. */
export function redact(text: string): string {
  return text
    .replace(/(x-access-token:|ghs_|ghp_|github_pat_|gho_)[A-Za-z0-9_\-]+/g, '$1***')
    .replace(/(Authorization:\s*\w+\s+)[A-Za-z0-9+/=._-]+/gi, '$1***')
    .replace(/(https?:\/\/)[^@\s/]+@/g, '$1***@');
}

export async function git(args: string[], opts: GitOptions): Promise<string> {
  const pre: string[] = ['-c', 'core.quotepath=false', '-c', 'safe.directory=*'];
  if (opts.token) {
    const basic = Buffer.from(`x-access-token:${opts.token}`).toString('base64');
    pre.push('-c', `http.extraheader=AUTHORIZATION: basic ${basic}`);
  }
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', LC_ALL: 'C' };
  const res = await runFile('git', [...pre, ...args], {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs ?? 120_000,
    env,
    signal: opts.signal,
  });
  if (res.exitCode !== 0) {
    const detail = redact((res.stderr || res.stdout).trim()).slice(0, 2000);
    throw new GitError(`git ${args[0]} failed${res.timedOut ? ' (timeout)' : ''}: ${detail}`, res);
  }
  return res.stdout.trim();
}

/** Returns null instead of throwing when the command fails. */
export async function gitMaybe(args: string[], opts: GitOptions): Promise<string | null> {
  try {
    return await git(args, opts);
  } catch {
    return null;
  }
}
