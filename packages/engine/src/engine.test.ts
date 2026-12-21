import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentRunResult, ExecutionEvent, ExecutionJob, ProjectExecutionConfig } from '@devos/shared';
import { decideToolUse, sanitizedEnv } from './providers/toolGuard.js';
import { parsePlan, parseReview, planJsonSchema, reviewJsonSchema } from './agents/schemas.js';
import { git } from './workspace/git.js';
import { WorkspaceManager } from './workspace/workspaceManager.js';
import { isUsageLimit, providerAccountProblem, runPipeline } from './pipeline.js';
import { detectChecks } from './checks/detect.js';
import type { AgentProvider, AgentSessionRequest } from './providers/provider.js';
import { redact } from './workspace/git.js';

const PLAN = {
  summary: 'Add a sum function',
  steps: [{ id: 's1', title: 'Implement sum', agent: 'coding', description: 'add sum.js', dependsOn: [] }],
  expectedFiles: ['sum.js'],
  acceptanceCriteria: ['sum(1,2) returns 3'],
  testingRequirements: ['unit test'],
  complexity: 'low',
  risk: 'low',
  risks: [],
};

describe('tool guard', () => {
  const cwd = path.resolve('/ws/task1');
  it('keeps file tools inside the workspace', () => {
    expect(decideToolUse('Read', { file_path: path.join(cwd, 'a.ts') }, { cwd, writable: false }).allow).toBe(true);
    expect(decideToolUse('Read', { file_path: path.resolve('/etc/passwd') }, { cwd, writable: false }).allow).toBe(false);
    expect(decideToolUse('Edit', { file_path: 'src/../../x' }, { cwd, writable: true }).allow).toBe(false);
  });
  it('read-only agents cannot write', () => {
    expect(decideToolUse('Write', { file_path: path.join(cwd, 'a.ts') }, { cwd, writable: false }).allow).toBe(false);
    expect(decideToolUse('Write', { file_path: path.join(cwd, 'a.ts') }, { cwd, writable: true }).allow).toBe(true);
  });
  it('blocks .env and .git writes, network tools and unknown tools', () => {
    expect(decideToolUse('Write', { file_path: path.join(cwd, '.env') }, { cwd, writable: true }).allow).toBe(false);
    expect(decideToolUse('Write', { file_path: path.join(cwd, '.env.example') }, { cwd, writable: true }).allow).toBe(true);
    expect(decideToolUse('Edit', { file_path: path.join(cwd, '.git', 'config') }, { cwd, writable: true }).allow).toBe(false);
    expect(decideToolUse('WebFetch', { url: 'https://x' }, { cwd, writable: true }).allow).toBe(false);
    expect(decideToolUse('Task', {}, { cwd, writable: true }).allow).toBe(false);
  });
  it('vets shell commands', () => {
    expect(decideToolUse('Bash', { command: 'npm test' }, { cwd, writable: true }).allow).toBe(true);
    expect(decideToolUse('Bash', { command: 'git push origin HEAD' }, { cwd, writable: true }).allow).toBe(false);
    expect(decideToolUse('Bash', { command: 'rm -rf src' }, { cwd, writable: true }).allow).toBe(false);
  });
  it('sanitized env withholds platform secrets', () => {
    const env = sanitizedEnv({ PATH: '/bin', JWT_SECRET: 's', GITHUB_APP_PRIVATE_KEY: 'k', MONGODB_URI: 'm', ANTHROPIC_API_KEY: 'a' });
    expect(env.PATH).toBe('/bin');
    expect(env.ANTHROPIC_API_KEY).toBe('a');
    expect(env.JWT_SECRET).toBeUndefined();
    expect(env.GITHUB_APP_PRIVATE_KEY).toBeUndefined();
    expect(env.MONGODB_URI).toBeUndefined();
  });
});

describe('check detection', () => {
  it('never makes the install step add a lockfile to the task changes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devos-detect-'));
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    const base = { commandTimeoutMs: 1000 } as unknown as ProjectExecutionConfig;
    expect((await detectChecks(dir, base)).config.installCommand).toBe('npm install --no-package-lock');
    await fs.writeFile(path.join(dir, 'package-lock.json'), '{}');
    expect((await detectChecks(dir, base)).config.installCommand).toBe('npm ci');
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('usage limits', () => {
  it('recognises quota errors but not ordinary failures', () => {
    expect(isUsageLimit("Claude Code returned an error result: You've hit your 5-hour limit · resets 5am")).toBe(true);
    expect(isUsageLimit('assistant error: rate_limit')).toBe(true);
    expect(isUsageLimit('Tests failed: expected 5, got 6')).toBe(false);
  });
  it('recognises credit, credential, spending-limit and network problems', () => {
    expect(providerAccountProblem('invalid_request_error: Your credit balance is too low to access the Anthropic API.')).toMatch(/credit/);
    expect(providerAccountProblem('authentication_error: invalid x-api-key')).toMatch(/authentication/);
    expect(providerAccountProblem('permission_error: DevOS task spending limit reached ($5.00 of $5.00)')).toMatch(/spending limit/);
    expect(providerAccountProblem('Anthropic API unreachable from the broker: timed out')).toMatch(/network/);
    expect(providerAccountProblem('Tests failed: expected 5, got 6')).toBeUndefined();
  });
});

describe('structured output parsing', () => {
  it('emits JSON Schemas the Claude Code CLI accepts (no draft 2020-12 $schema tag)', () => {
    for (const sc of [planJsonSchema, reviewJsonSchema]) {
      expect(sc).not.toHaveProperty('$schema');
      expect(sc.type).toBe('object');
    }
  });
  it('parses a plan from structured output or a JSON block', () => {
    expect(parsePlan(PLAN, '').steps).toHaveLength(1);
    expect(parsePlan(undefined, 'here:\n```json\n' + JSON.stringify(PLAN) + '\n```').summary).toBe('Add a sum function');
    expect(() => parsePlan({ summary: 'x' }, '')).toThrow();
  });
  it('a critical finding forces a failing review', () => {
    const r = parseReview({ verdict: 'pass', summary: 's', requirementsMet: true, findings: [{ severity: 'critical', category: 'security', message: 'sql injection' }] }, '');
    expect(r.verdict).toBe('fail');
  });
  it('redacts tokens from git output', () => {
    expect(redact('https://x-access-token:ghs_abc123@github.com/a/b')).not.toContain('ghs_abc123');
    expect(redact('AUTHORIZATION: basic eC1hY2Nlc3M=')).toContain('***');
  });
});

/** Scripted provider: stands in for Claude Code so the pipeline runs deterministically. */
class ScriptedProvider implements AgentProvider {
  readonly name = 'scripted';
  calls: AgentSessionRequest[] = [];
  constructor(private readonly script: Partial<Record<string, (req: AgentSessionRequest, n: number) => Promise<Partial<AgentRunResult>>>>) {}
  async run(req: AgentSessionRequest): Promise<AgentRunResult> {
    this.calls.push(req);
    const n = this.calls.filter((c) => c.agent === req.agent).length;
    const fn = this.script[req.agent];
    const out = fn ? await fn(req, n) : {};
    return {
      agent: req.agent,
      ok: true,
      text: '',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.001, durationMs: 1 },
      denials: [],
      ...out,
    };
  }
}

describe('pipeline (real git, scripted provider)', () => {
  let tmp: string;
  let origin: string;
  let devRepo: string;
  let wsRoot: string;

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'devos-engine-'));
    origin = path.join(tmp, 'origin.git');
    devRepo = path.join(tmp, 'dev');
    wsRoot = path.join(tmp, 'workspaces');
    await git(['init', '--bare', '-b', 'main', origin], { cwd: tmp });
    await fs.mkdir(devRepo);
    await git(['init', '-b', 'main'], { cwd: devRepo });
    await fs.writeFile(
      path.join(devRepo, 'package.json'),
      JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node test.js' } }, null, 2),
    );
    await fs.writeFile(
      path.join(devRepo, 'test.js'),
      "const fs=require('fs');if(!fs.existsSync('./sum.js')){console.error('sum.js missing');process.exit(1)}\nconst sum=require('./sum.js');if(sum(1,2)!==3){console.error('expected 3 got '+sum(1,2));process.exit(1)}console.log('ok');\n",
    );
    await git(['add', '-A'], { cwd: devRepo });
    await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: devRepo });
    await git(['remote', 'add', 'origin', origin], { cwd: devRepo });
    await git(['push', 'origin', 'main'], { cwd: devRepo });
  }, 60_000);

  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  });

  const config = (): ProjectExecutionConfig => ({
    localPath: devRepo,
    defaultBranch: 'main',
    installCommand: 'node -e "0"',
    trustRepoSettings: false,
    maxRepairAttempts: 3,
    commandTimeoutMs: 60_000,
    sessionTimeoutMs: 60_000,
  });

  const job = (taskId: string, agents: ExecutionJob['agents']): ExecutionJob => ({
    taskId,
    projectId: 'p1',
    title: 'Add sum',
    instructions: 'Add sum.js exporting sum(a,b)',
    mode: 'local',
    agents,
    branchName: `devos/add-sum-${taskId}`,
    config: config(),
    allowPush: taskId === 't1',
  });

  it('plans, codes, repairs a failing test, reviews, commits and pushes (verified)', async () => {
    const provider = new ScriptedProvider({
      planning: async () => ({ structured: PLAN }),
      // Buggy first implementation: the test fails, the debugging agent must fix it.
      coding: async (req) => {
        await fs.writeFile(path.join(req.cwd, 'sum.js'), 'module.exports=(a,b)=>a-b;\n');
        return { text: 'implemented' };
      },
      debugging: async (req) => {
        expect(req.prompt).toContain('expected 3 got -1');
        await fs.writeFile(path.join(req.cwd, 'sum.js'), 'module.exports=(a,b)=>a+b;\n');
        return { text: 'fixed operator' };
      },
      reviewing: async (req) => {
        expect(req.writable).toBe(false);
        expect(req.prompt).toContain('sum.js');
        return { structured: { verdict: 'pass', summary: 'fine', requirementsMet: true, findings: [] } };
      },
    });
    const events: ExecutionEvent[] = [];
    const ws = new WorkspaceManager(wsRoot, [tmp]);
    const out = await runPipeline(job('t1', ['planning', 'coding', 'debugging', 'reviewing']), { provider, workspaces: ws, emit: (e) => events.push(e) }, new AbortController().signal);

    expect(out.error).toBeUndefined();
    expect(out.status).toBe('succeeded');
    expect(out.repairAttempts).toBe(1);
    expect(out.checks.filter((c) => c.name === 'test').map((c) => c.status)).toEqual(['failed', 'passed']);
    expect(out.review?.verdict).toBe('pass');
    expect(out.git?.pushed).toBe(true);
    expect(out.git?.changedFiles).toEqual(['sum.js']);
    // The push really landed on the remote.
    const remote = await git(['rev-parse', 'refs/heads/devos/add-sum-t1'], { cwd: origin });
    expect(remote).toBe(out.git?.commitSha);
    // The developer's own checkout was not touched.
    expect(await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: devRepo })).toBe('main');
    await expect(fs.stat(path.join(devRepo, 'sum.js'))).rejects.toThrow();
    // Status events follow the state machine order.
    const statuses = events.filter((e) => e.kind === 'status').map((e) => e.status);
    expect(statuses).toEqual(['PLANNING', 'RUNNING', 'TESTING', 'RUNNING', 'TESTING', 'REVIEWING']);
    // Successful worktree is cleaned up.
    await expect(fs.stat(path.join(wsRoot, 't1'))).rejects.toThrow();
  }, 120_000);

  it('stops after the repair limit and reports needs_attention without claiming success', async () => {
    const provider = new ScriptedProvider({
      planning: async () => ({ structured: PLAN }),
      coding: async (req) => {
        await fs.writeFile(path.join(req.cwd, 'sum.js'), 'module.exports=(a,b)=>a*b;\n');
        return {};
      },
      debugging: async () => ({ text: 'could not fix' }),
    });
    const out = await runPipeline(job('t2', ['planning', 'coding', 'debugging']), { provider, workspaces: new WorkspaceManager(wsRoot, [tmp]), emit: () => undefined }, new AbortController().signal);
    expect(out.status).toBe('needs_attention');
    expect(out.repairAttempts).toBe(3);
    expect(out.error).toContain('test');
    expect(out.git?.pushed).toBe(false);
    // Kept for inspection.
    await expect(fs.stat(path.join(wsRoot, 't2', 'sum.js'))).resolves.toBeTruthy();
  }, 120_000);

  it('blocks when the review finds a critical issue', async () => {
    const provider = new ScriptedProvider({
      planning: async () => ({ structured: PLAN }),
      coding: async (req) => {
        await fs.writeFile(path.join(req.cwd, 'sum.js'), 'module.exports=(a,b)=>a+b;\n');
        return {};
      },
      reviewing: async () => ({ structured: { verdict: 'pass', summary: 'x', requirementsMet: true, findings: [{ severity: 'critical', category: 'security', message: 'bad' }] } }),
    });
    const out = await runPipeline(job('t3', ['planning', 'coding', 'reviewing']), { provider, workspaces: new WorkspaceManager(wsRoot, [tmp]), emit: () => undefined }, new AbortController().signal);
    expect(out.status).toBe('needs_attention');
    expect(out.review?.verdict).toBe('fail');
    expect(provider.calls.filter((c) => c.agent === 'reviewing')).toHaveLength(2);
  }, 120_000);

  it('refuses directories outside the allow-list and protected branches', async () => {
    const provider = new ScriptedProvider({});
    const j = job('t4', ['planning']);
    const out = await runPipeline(j, { provider, workspaces: new WorkspaceManager(wsRoot, [path.join(tmp, 'elsewhere')]), emit: () => undefined }, new AbortController().signal);
    expect(out.status).toBe('failed');
    expect(out.error).toContain('allow-listed');
    const out2 = await runPipeline({ ...job('t5', ['planning']), branchName: 'main' }, { provider, workspaces: new WorkspaceManager(wsRoot, [tmp]), emit: () => undefined }, new AbortController().signal);
    expect(out2.error).toContain('protected branch');
  }, 60_000);

  it('honours cancellation', async () => {
    const ctrl = new AbortController();
    const provider = new ScriptedProvider({
      planning: async () => {
        ctrl.abort();
        return { structured: PLAN };
      },
    });
    const out = await runPipeline(job('t6', ['planning', 'coding']), { provider, workspaces: new WorkspaceManager(wsRoot, [tmp]), emit: () => undefined }, ctrl.signal);
    expect(out.status).toBe('cancelled');
  }, 60_000);

  it('removes the worktree and empty branch on cancel, keeps both on pause', async () => {
    for (const [id, reason] of [['t7', 'cancel'], ['t8', 'pause']] as const) {
      const ctrl = new AbortController();
      let dir = '';
      const provider = new ScriptedProvider({
        planning: async (req) => {
          dir = req.cwd;
          ctrl.abort(reason);
          return { structured: PLAN };
        },
      });
      const j = job(id, ['planning', 'coding']);
      const out = await runPipeline(j, { provider, workspaces: new WorkspaceManager(wsRoot, [tmp]), emit: () => undefined }, ctrl.signal);
      expect(out.status).toBe('cancelled');
      const dirExists = await fs.stat(dir).then(() => true, () => false);
      const branch = await git(['branch', '--list', j.branchName], { cwd: devRepo });
      if (reason === 'cancel') {
        expect(dirExists).toBe(false);
        expect(branch).toBe('');
      } else {
        expect(dirExists).toBe(true);
        expect(branch).toContain(j.branchName);
      }
    }
  }, 60_000);
});
