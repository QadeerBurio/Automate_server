import { spawn, execFile } from 'node:child_process';

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
}

const MAX_CAPTURE = 200_000;

function append(buf: string, chunk: string): string {
  const next = buf + chunk;
  return next.length > MAX_CAPTURE ? next.slice(next.length - MAX_CAPTURE) : next;
}

/** Kill a process and all its children (npm test spawns grandchildren). */
function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => undefined);
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
}

/**
 * Run an executable with arguments, no shell. Used for git so branch names and
 * paths can never be interpreted as shell syntax.
 */
export function runFile(
  file: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<RunResult> {
  return runInternal(file, args, false, opts);
}

/**
 * Run a project-configured command line through the platform shell. Callers
 * must have vetted `command` with the command policy first.
 */
export function runShell(
  command: string,
  opts: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal; onOutput?: (chunk: string) => void },
): Promise<RunResult> {
  return runInternal(command, [], true, opts);
}

function runInternal(
  file: string,
  args: string[],
  shell: boolean,
  opts: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal; onOutput?: (chunk: string) => void },
): Promise<RunResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      shell,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child.pid);
        }, opts.timeoutMs)
      : undefined;
    const onAbort = () => {
      cancelled = true;
      killTree(child.pid);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (d: Buffer) => {
      const s = d.toString();
      stdout = append(stdout, s);
      opts.onOutput?.(s);
    });
    child.stderr?.on('data', (d: Buffer) => {
      const s = d.toString();
      stderr = append(stderr, s);
      opts.onOutput?.(s);
    });
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, stdout, stderr, timedOut, cancelled, durationMs: Date.now() - started });
    };
    child.on('error', (err) => {
      stderr = append(stderr, `\n${err.message}`);
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

export function tail(text: string, chars = 4000): string {
  return text.length > chars ? '…' + text.slice(text.length - chars) : text;
}
