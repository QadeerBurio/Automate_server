import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CommandApprovalRequest, ExecutionEvent, ExecutionJob, ExecutionOutcome } from '@devos/shared';
import { encode, lineDecoder, type ChildMessage } from './protocol.js';

export interface SandboxOptions {
  driver: 'process' | 'docker';
  /** docker: image built from deploy/Dockerfile.runner */
  image?: string;
  /** docker: e.g. "2g" */
  memory?: string;
  /** docker: e.g. "2" */
  cpus?: string;
  pidsLimit?: number;
  /**
   * docker: network for the container. Agents need api.anthropic.com and
   * github.com; use a network whose egress is limited to those hosts in
   * production (see DEVELOPMENT.md). Default "bridge".
   */
  network?: string;
  /** Hard wall-clock limit for the whole run. */
  timeoutMs: number;
  /** process driver: where task clones are created. */
  workspaceRoot?: string;
  /** process driver only, tests: scripted provider module + file:// remotes. Never used with docker. */
  providerModule?: string;
  /** Extra env passed to the runner (docker: names only, values come from this process). */
  passEnv?: string[];
  /**
   * docker: HTTP(S) proxy every outbound request must go through, e.g.
   * "http://egress-proxy:8888". Use with an internal network that has no
   * direct route out, so the proxy's domain allowlist is the only exit.
   */
  proxy?: string;
  /**
   * Values for the runner's environment that must not appear on a command line
   * (docker: passed as `-e NAME` with the value in the docker CLI's own env).
   * When it sets ANTHROPIC_API_KEY or ANTHROPIC_BASE_URL (the LLM broker's task
   * token), the host's own Anthropic/Claude credentials are never forwarded.
   */
  secretEnv?: Record<string, string>;
  /** docker: extra hosts reached directly, not through the proxy (e.g. "llm-broker"). */
  noProxyHosts?: string[];
}

export interface SandboxHandlers {
  emit: (e: ExecutionEvent) => void;
  requestApproval: (r: CommandApprovalRequest) => Promise<boolean>;
  log?: (line: string) => void;
}

const PROVIDER_CREDENTIALS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN'];
const DEFAULT_PASS_ENV = [...PROVIDER_CREDENTIALS, 'CLAUDE_MODEL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'];
const brokered = (o: SandboxOptions) => Boolean(o.secretEnv && ('ANTHROPIC_API_KEY' in o.secretEnv || 'ANTHROPIC_BASE_URL' in o.secretEnv));
/** Env names forwarded from this process: never the host's provider credentials when a broker token is used. */
function passNames(o: SandboxOptions): string[] {
  const names = [...DEFAULT_PASS_ENV, ...(o.passEnv ?? [])];
  return brokered(o) ? names.filter((n) => !PROVIDER_CREDENTIALS.includes(n)) : names;
}

/**
 * Build the `docker run` argument list (exported for tests).
 *
 * Isolation model: one container per task, removed on exit (--rm), with
 * the image's non-root user, no Linux capabilities, no privilege escalation,
 * memory/CPU/PID limits and a read-only root filesystem. The only writable
 * places are RAM-backed /tmp and home, and /work, an anonymous volume that
 * --rm deletes with the container. There are deliberately no bind mounts:
 * the container never sees the host filesystem, other tasks' workspaces or
 * the Docker socket.
 */
export function dockerArgs(job: ExecutionJob, o: SandboxOptions): string[] {
  const args = [
    'run', '--rm', '-i',
    '--name', `devos-task-${job.taskId}`,
    '--memory', o.memory ?? '2g',
    '--memory-swap', o.memory ?? '2g',
    '--cpus', o.cpus ?? '2',
    '--pids-limit', String(o.pidsLimit ?? 512),
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--read-only',
    '--network', o.network ?? 'bridge',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m',
    '--tmpfs', '/home/devos:rw,nosuid,nodev,size=512m,uid=1001,gid=1001',
    '--mount', 'type=volume,dst=/work',
    '--stop-timeout', '10',
    '--label', `devos.task=${job.taskId}`,
  ];
  if (o.proxy) {
    // Not secret: only the proxy address. Lower-case variants for git/curl, upper-case for Node/npm.
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) args.push('-e', `${k}=${o.proxy}`);
    const noProxy = ['localhost', '127.0.0.1', ...(o.noProxyHosts ?? [])].join(',');
    args.push('-e', `NO_PROXY=${noProxy}`, '-e', `no_proxy=${noProxy}`);
  }
  const passProxyEnv = !o.proxy; // with an explicit proxy, never forward the host's own proxy settings
  for (const name of passNames(o)) {
    if (!passProxyEnv && /^(HTTPS?|NO)_PROXY$/i.test(name)) continue;
    if (o.secretEnv && name in o.secretEnv) continue;
    if (process.env[name]) args.push('-e', name);
  }
  for (const name of Object.keys(o.secretEnv ?? {})) args.push('-e', name); // value comes from the docker CLI's env
  args.push(o.image ?? 'devos-runner:latest');
  return args;
}

/**
 * Run a job in a sandbox and stream its events. Resolves with the outcome;
 * a crashed or killed sandbox resolves as `failed`, never as success.
 */
export function runInSandbox(job: ExecutionJob, o: SandboxOptions, h: SandboxHandlers, signal: AbortSignal): Promise<ExecutionOutcome> {
  if (job.mode !== 'cloud') return Promise.resolve(fail(job, 'Sandboxes run cloud jobs only'));
  const cli = runnerCliPath();
  const child =
    o.driver === 'docker'
      ? spawn('docker', dockerArgs(job, o), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ...(o.secretEnv ?? {}) } })
      : spawn(process.execPath, [cli], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: {
            ...pick(process.env, [...passNames(o), 'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ComSpec']),
            ...(o.secretEnv ?? {}),
            ...(o.workspaceRoot ? { DEVOS_WORKSPACE_ROOT: o.workspaceRoot } : {}),
            ...(o.providerModule ? { DEVOS_RUNNER_PROVIDER_MODULE: o.providerModule, DEVOS_RUNNER_ALLOW_FILE_REMOTES: '1' } : {}),
          },
        });

  return new Promise((resolve) => {
    let outcome: ExecutionOutcome | undefined;
    let stderr = '';
    let settled = false;
    const finish = (r: ExecutionOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const kill = () => {
      if (o.driver === 'docker') spawn('docker', ['kill', `devos-task-${job.taskId}`], { stdio: 'ignore', windowsHide: true });
      child.kill('SIGKILL');
    };
    const onAbort = () => {
      const reason = signal.reason === 'cancel' || signal.reason === 'pause' ? signal.reason : undefined;
      child.stdin?.write(encode({ type: 'cancel', reason }));
      setTimeout(kill, 15_000).unref();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      kill();
      finish(fail(job, `Sandbox exceeded ${Math.round(o.timeoutMs / 60_000)} min limit`));
    }, o.timeoutMs);

    child.stdout?.on(
      'data',
      lineDecoder<ChildMessage>(
        (m) => {
          if (m.type === 'event') h.emit(m.event);
          else if (m.type === 'outcome') outcome = m.outcome;
          else if (m.type === 'approval_request') {
            h.requestApproval(m.request)
              .catch(() => false)
              .then((approved) => child.stdin?.write(encode({ type: 'approval_response', id: m.id, approved })));
          }
        },
        (line) => h.log?.(line),
      ),
    );
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.on('error', (err) => finish(fail(job, `Could not start sandbox (${o.driver}): ${err.message}`)));
    child.on('close', (code) => {
      if (outcome) finish(outcome);
      else finish(signal.aborted ? { ...fail(job, 'Cancelled'), status: 'cancelled' } : fail(job, `Sandbox exited with code ${code}: ${stderr.trim().slice(-1500)}`));
    });
    child.stdin?.write(encode({ type: 'job', job }));
  });
}

/** dist/runner/cli.js next to this file, or the built copy when running from src (tests). */
function runnerCliPath(): string {
  const sibling = fileURLToPath(new URL('./cli.js', import.meta.url));
  if (existsSync(sibling)) return sibling;
  return fileURLToPath(new URL('../../dist/runner/cli.js', import.meta.url));
}

function fail(job: ExecutionJob, error: string): ExecutionOutcome {
  return { taskId: job.taskId, status: 'failed', agentRuns: [], checks: [], repairAttempts: 0, error };
}

function pick(env: NodeJS.ProcessEnv, keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) if (env[k] !== undefined) out[k] = env[k]!;
  return out;
}
