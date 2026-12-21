#!/usr/bin/env node
/**
 * Sandboxed runner entrypoint. Reads one `job` message from stdin, runs the
 * pipeline, and reports over stdout (see protocol.ts). Used as the Docker
 * image entrypoint and by the `process` sandbox driver.
 */
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import type { ExecutionJob } from '@devos/shared';
import { runPipeline } from '../pipeline.js';
import { ClaudeCodeProvider } from '../providers/claudeCode.js';
import type { AgentProvider } from '../providers/provider.js';
import { WorkspaceManager } from '../workspace/workspaceManager.js';
import { encode, lineDecoder, type ChildMessage, type ParentMessage } from './protocol.js';

const send = (m: ChildMessage) => process.stdout.write(encode(m));

async function loadProvider(): Promise<AgentProvider> {
  // Only used by tests of the process driver; the Docker image never sets it.
  const mod = process.env.DEVOS_RUNNER_PROVIDER_MODULE;
  if (mod) return (await import(pathToFileURL(path.resolve(mod)).href)).default as AgentProvider;
  return new ClaudeCodeProvider({ model: process.env.CLAUDE_MODEL || undefined });
}

async function main() {
  const ctrl = new AbortController();
  const pending = new Map<string, (ok: boolean) => void>();
  let jobResolve!: (j: ExecutionJob) => void;
  const jobPromise = new Promise<ExecutionJob>((r) => (jobResolve = r));
  let seq = 0;

  process.stdin.on(
    'data',
    lineDecoder<ParentMessage>((m) => {
      if (m.type === 'job') jobResolve(m.job);
      else if (m.type === 'cancel') ctrl.abort(m.reason);
      else if (m.type === 'approval_response') pending.get(m.id)?.(m.approved);
    }),
  );
  process.stdin.on('end', () => ctrl.abort()); // parent went away

  const job = await jobPromise;
  const root = path.resolve(process.env.DEVOS_WORKSPACE_ROOT ?? path.join(os.tmpdir(), 'devos-runner'));
  const outcome = await runPipeline(
    job,
    {
      provider: await loadProvider(),
      workspaces: new WorkspaceManager(root, [], { allowFileRemotes: process.env.DEVOS_RUNNER_PROVIDER_MODULE !== undefined && process.env.DEVOS_RUNNER_ALLOW_FILE_REMOTES === '1' }),
      emit: (event) => send({ type: 'event', event }),
      requestApproval: (request) =>
        new Promise<boolean>((resolve) => {
          const id = String(++seq);
          pending.set(id, (ok) => {
            pending.delete(id);
            resolve(ok);
          });
          send({ type: 'approval_request', id, request });
        }),
    },
    ctrl.signal,
  );
  send({ type: 'outcome', outcome });
  process.exit(0);
}

main().catch((e) => {
  process.stderr.write(`runner crashed: ${e instanceof Error ? e.stack : String(e)}\n`);
  process.exit(1);
});
