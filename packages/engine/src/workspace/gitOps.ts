import type { GitResult } from '@devos/shared';
import { git, gitMaybe } from './git.js';
import type { Workspace } from './workspaceManager.js';

/** Files that must never be committed by an agent, even if not gitignored. */
const FORBIDDEN_COMMIT = [/(^|\/)\.env(\.(?!example$)[\w-]+)?$/, /\.(pem|key|p12|pfx)$/i, /(^|\/)id_(rsa|ed25519)$/];

export async function changedFiles(ws: Workspace): Promise<string[]> {
  const committed = (await git(['diff', '--name-only', `${ws.baseSha}..HEAD`], { cwd: ws.dir })).split('\n');
  const working = (await git(['status', '--porcelain', '--untracked-files=all'], { cwd: ws.dir }))
    .split('\n')
    .map((l) => l.slice(3).trim().replace(/^"|"$/g, ''))
    .map((p) => (p.includes(' -> ') ? p.split(' -> ')[1] : p));
  return [...new Set([...committed, ...working].filter(Boolean))].sort();
}

/** Diff of everything the task changed (committed + uncommitted) against its base. */
export async function taskDiff(ws: Workspace, maxChars = 120_000): Promise<string> {
  await git(['add', '-A', '--intent-to-add'], { cwd: ws.dir }).catch(() => undefined);
  const diff = await git(['diff', ws.baseSha], { cwd: ws.dir });
  return diff.length > maxChars ? diff.slice(0, maxChars) + `\n… diff truncated (${diff.length} chars total)` : diff;
}

export class UnsafeCommitError extends Error {
  override name = 'UnsafeCommitError';
}

/**
 * Commit all task changes on the task branch and push it, then read the remote
 * ref back to verify the push really landed (spec §21 rule 16).
 */
export async function commitAndPush(
  ws: Workspace,
  message: string,
  opts: { push: boolean; signal?: AbortSignal },
): Promise<GitResult> {
  const current = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ws.dir });
  if (current !== ws.branch) throw new UnsafeCommitError(`Workspace is on ${current}, expected task branch ${ws.branch}`);

  await git(['add', '-A'], { cwd: ws.dir });
  const staged = (await git(['diff', '--cached', '--name-only'], { cwd: ws.dir })).split('\n').filter(Boolean);
  const bad = staged.filter((f) => FORBIDDEN_COMMIT.some((re) => re.test(f)));
  if (bad.length) {
    await git(['reset', '-q', '--', ...bad], { cwd: ws.dir });
    throw new UnsafeCommitError(`Refusing to commit secret-like files: ${bad.join(', ')}`);
  }

  let commitSha: string | undefined;
  if (staged.length) {
    await git(
      ['-c', 'user.name=Autonomous DevOS', '-c', 'user.email=devos-bot@users.noreply.github.com', 'commit', '-q', '-m', message],
      { cwd: ws.dir },
    );
  }
  const head = await git(['rev-parse', 'HEAD'], { cwd: ws.dir });
  if (head !== ws.baseSha) commitSha = head;

  const files = await changedFiles(ws);
  const diffStat = await git(['diff', '--stat', `${ws.baseSha}..HEAD`], { cwd: ws.dir });
  const result: GitResult = { branch: ws.branch, baseBranch: ws.baseBranch, commitSha, pushed: false, changedFiles: files, diffStat };
  if (!opts.push || !commitSha) return result;

  // Never --force: if the remote branch moved, the push fails and the task needs attention.
  await git(['push', 'origin', `HEAD:refs/heads/${ws.branch}`], { cwd: ws.dir, token: ws.token, signal: opts.signal, timeoutMs: 300_000 });
  const remote = await gitMaybe(['ls-remote', 'origin', `refs/heads/${ws.branch}`], { cwd: ws.dir, token: ws.token });
  const remoteSha = remote?.split(/\s+/)[0];
  result.remoteSha = remoteSha;
  result.pushed = remoteSha === head;
  return result;
}
