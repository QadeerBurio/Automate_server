import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CommandApprovalRequest, ExecutionEvent, ExecutionJob } from '@devos/shared';
import { git } from './workspace/git.js';
import { dockerArgs, runInSandbox } from './runner/sandbox.js';
import { decideToolUse } from './providers/toolGuard.js';

/**
 * Runs the real runner CLI (dist/runner/cli.js) as a separate process over the
 * stdin/stdout protocol. Only the AI provider is a scripted module.
 */
let tmp: string;
let originUrl: string;
let providerModule: string;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'devos-sandbox-'));
  const origin = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  await git(['init', '--bare', '-b', 'main', origin], { cwd: tmp });
  await fs.mkdir(seed);
  await git(['init', '-b', 'main'], { cwd: seed });
  await fs.writeFile(path.join(seed, 'package.json'), JSON.stringify({ name: 's', scripts: { test: 'node test.js' } }));
  await fs.writeFile(path.join(seed, 'test.js'), "if(require('./v.js')!==42)process.exit(1)\n");
  await git(['add', '-A'], { cwd: seed });
  await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: seed });
  await git(['push', origin, 'main'], { cwd: seed });
  originUrl = pathToFileURL(origin).href;

  // Scripted provider: the coding agent asks for approval of a risky command mid-session.
  providerModule = path.join(tmp, 'provider.mjs');
  await fs.writeFile(
    providerModule,
    `import fs from 'node:fs/promises'; import path from 'node:path';
const PLAN={summary:'v',steps:[{id:'1',title:'v',agent:'coding',description:'',dependsOn:[]}],expectedFiles:['v.js'],acceptanceCriteria:['v is 42'],testingRequirements:[],complexity:'low',risk:'low',risks:[]};
export default { name:'scripted', async run(req){
  const r={agent:req.agent,ok:true,text:'',usage:{inputTokens:1,outputTokens:1,cacheReadTokens:0,cacheCreationTokens:0,costUsd:0,durationMs:1},denials:[]};
  if(req.agent==='planning') r.structured=PLAN;
  if(req.agent==='coding'){
    const approved = await req.requestApproval({tool:'Bash',command:'rm -rf build',reason:'recursive force delete'});
    await fs.writeFile(path.join(req.cwd,'v.js'),'module.exports=42;\\n');
    await fs.writeFile(path.join(req.cwd,'approved.txt'), String(approved));
  }
  return r; } };`,
  );
}, 60_000);

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
});

const job = (taskId: string): ExecutionJob => ({
  taskId,
  projectId: 'p',
  title: 'Set v',
  instructions: 'v.js exports 42',
  mode: 'cloud',
  agents: ['planning', 'coding'],
  branchName: `devos/v-${taskId}`,
  allowPush: true,
  config: {
    repositoryUrl: originUrl,
    defaultBranch: 'main',
    installCommand: 'node -e "0"',
    trustRepoSettings: false,
    maxRepairAttempts: 1,
    commandTimeoutMs: 60_000,
    sessionTimeoutMs: 60_000,
  },
});

describe('sandboxed runner (process driver)', () => {
  it('runs the pipeline in a separate process, round-trips an approval, and pushes a verified commit', async () => {
    const events: ExecutionEvent[] = [];
    const approvals: CommandApprovalRequest[] = [];
    const out = await runInSandbox(
      job('s1'),
      { driver: 'process', timeoutMs: 120_000, providerModule, workspaceRoot: path.join(tmp, 'ws') },
      {
        emit: (e) => events.push(e),
        requestApproval: async (r) => {
          approvals.push(r);
          return true;
        },
      },
      new AbortController().signal,
    );
    expect(out.error).toBeUndefined();
    expect(out.status).toBe('succeeded');
    expect(approvals).toEqual([{ taskId: 's1', agent: 'coding', tool: 'Bash', command: 'rm -rf build', reason: 'recursive force delete' }]);
    expect(out.git?.pushed).toBe(true);
    expect(out.git?.changedFiles.sort()).toEqual(['approved.txt', 'v.js']);
    const remote = await git(['ls-remote', originUrl, 'refs/heads/devos/v-s1'], { cwd: tmp });
    expect(remote.split(/\s+/)[0]).toBe(out.git?.commitSha);
    const approvedFile = await git(['show', `${out.git?.commitSha}:approved.txt`], { cwd: path.join(tmp, 'origin.git') });
    expect(approvedFile).toBe('true');
    expect(events.some((e) => e.kind === 'status' && e.status === 'TESTING')).toBe(true);
  }, 180_000);

  it('a rejected approval reaches the agent as false', async () => {
    const out = await runInSandbox(
      job('s2'),
      { driver: 'process', timeoutMs: 120_000, providerModule, workspaceRoot: path.join(tmp, 'ws') },
      { emit: () => undefined, requestApproval: async () => false },
      new AbortController().signal,
    );
    expect(out.status).toBe('succeeded');
    const approvedFile = await git(['show', `${out.git?.commitSha}:approved.txt`], { cwd: path.join(tmp, 'origin.git') });
    expect(approvedFile).toBe('false');
  }, 180_000);

  it('reports a failed start instead of success, and refuses local jobs', async () => {
    const bad = await runInSandbox({ ...job('s3'), config: { ...job('s3').config, repositoryUrl: 'https://evil.example/x.git' } }, { driver: 'process', timeoutMs: 60_000, providerModule, workspaceRoot: path.join(tmp, 'ws') }, { emit: () => undefined, requestApproval: async () => false }, new AbortController().signal);
    expect(bad.status).toBe('failed');
    expect(bad.error).toContain('github.com');
    const local = await runInSandbox({ ...job('s4'), mode: 'local' }, { driver: 'process', timeoutMs: 1000 }, { emit: () => undefined, requestApproval: async () => false }, new AbortController().signal);
    expect(local.status).toBe('failed');
  }, 60_000);

  it('builds a locked-down docker command without leaking secret values', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-secret-value';
    const args = dockerArgs({ ...job('d1'), gitToken: 'ghs_tokenvalue' }, { driver: 'docker', timeoutMs: 1, memory: '1g', cpus: '1', network: 'devos-egress' });
    const joined = args.join(' ');
    for (const flag of ['--cap-drop ALL', '--security-opt no-new-privileges', '--memory 1g', '--cpus 1', '--pids-limit 512', '--network devos-egress', '-e ANTHROPIC_API_KEY']) expect(joined).toContain(flag);
    expect(joined).not.toContain('sk-secret-value');
    expect(joined).not.toContain('ghs_tokenvalue');
    delete process.env.ANTHROPIC_API_KEY;
  });

  it('never gives a sandbox host files, the Docker socket or extra privileges', () => {
    process.env.HTTPS_PROXY = 'http://host-proxy:1';
    const args = dockerArgs(job('d2'), { driver: 'docker', timeoutMs: 1, network: 'devos-sandbox', proxy: 'http://egress-proxy:8888' });
    const joined = args.join(' ');
    for (const flag of ['--read-only', '--rm', '--mount type=volume,dst=/work', '--network devos-sandbox', '-e HTTPS_PROXY=http://egress-proxy:8888', '-e https_proxy=http://egress-proxy:8888']) expect(joined).toContain(flag);
    // No host paths of any kind: no -v, no bind mounts, no socket, no privileged mode or host namespaces.
    expect(args).not.toContain('-v');
    expect(args).not.toContain('--volume');
    expect(joined).not.toMatch(/type=bind|docker\.sock|--privileged|--pid[ =]host|--network[ =]host|--ipc[ =]host|--cap-add|--device/);
    // With an explicit proxy, the host's own proxy setting is not forwarded.
    expect(joined).not.toContain('host-proxy');
    // The only writable volume is anonymous (no source), so --rm deletes it.
    const mount = args[args.indexOf('--mount') + 1];
    expect(mount).not.toMatch(/src=|source=/);
    delete process.env.HTTPS_PROXY;
  });

  it('with a broker token, never forwards the host provider credentials or puts the token on the command line', () => {
    process.env.ANTHROPIC_API_KEY = 'host-reusable-test-key';
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'host-oauth-token';
    const token = 'dvt_task_scoped_token_value';
    const args = dockerArgs(job('d3'), {
      driver: 'docker', timeoutMs: 1, network: 'devos-sandbox', proxy: 'http://egress-proxy:8888', noProxyHosts: ['llm-broker'],
      secretEnv: { ANTHROPIC_API_KEY: token, ANTHROPIC_BASE_URL: 'http://llm-broker:8080' },
    });
    const joined = args.join(' ');
    expect(joined).not.toContain(token);
    expect(joined).not.toContain('host-reusable-test-key');
    expect(args.filter((a) => a === 'ANTHROPIC_API_KEY')).toHaveLength(1); // the name once, the value comes from the docker CLI env
    expect(args).toContain('ANTHROPIC_BASE_URL');
    expect(args).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(joined).toContain('NO_PROXY=localhost,127.0.0.1,llm-broker');
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  });

  it('marks risky commands as approvable and blocked ones as not', () => {
    const cwd = path.resolve('/ws');
    const risky = decideToolUse('Bash', { command: 'rm -rf dist' }, { cwd, writable: true });
    expect(risky.allow).toBe(false);
    expect(!risky.allow && risky.approval?.command).toBe('rm -rf dist');
    const blocked = decideToolUse('Bash', { command: 'git push --force' }, { cwd, writable: true });
    expect(!blocked.allow && blocked.approval).toBeUndefined();
  });
});
