import fs from 'node:fs/promises';
import path from 'node:path';
import { isPathInside, isProtectedBranch, type ExecutionJob } from '@devos/shared';
import { git, gitMaybe } from './git.js';

export interface Workspace {
  /** Absolute path the agents work in. */
  dir: string;
  branch: string;
  baseBranch: string;
  /** Commit the task branch started from; the diff for review is base..HEAD. */
  baseSha: string;
  kind: 'worktree' | 'clone';
  /** For worktrees: the developer's repository the worktree belongs to. */
  sourceRepo?: string;
  token?: string;
}

export class WorkspaceError extends Error {
  override name = 'WorkspaceError';
}

/**
 * Creates one isolated working directory per task (spec §3.2 "Never allow two
 * agents to modify the same working directory concurrently").
 *
 * - Local mode: a `git worktree` of the developer's repository on a new task
 *   branch, so their own checkout and uncommitted work are never touched.
 * - Cloud mode: a fresh clone of the GitHub repository.
 *
 * A lock file in each workspace plus an in-process set prevent two executors
 * from using the same directory at once.
 */
export class WorkspaceManager {
  private readonly inUse = new Set<string>();

  constructor(
    private readonly root: string,
    private readonly allowedProjectRoots: string[] = [],
    /** Test-only: also accept file:// remotes for cloud clones. */
    private readonly opts: { allowFileRemotes?: boolean } = {},
  ) {
    if (!path.isAbsolute(root)) throw new WorkspaceError(`Workspace root must be absolute: ${root}`);
  }

  workspaceDir(taskId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(taskId)) throw new WorkspaceError(`Invalid task id: ${taskId}`);
    return path.join(this.root, taskId);
  }

  /** Local agents may only open project directories the machine owner allow-listed. */
  assertLocalPathAllowed(localPath: string): void {
    if (!path.isAbsolute(localPath)) throw new WorkspaceError('Project local path must be absolute');
    if (this.allowedProjectRoots.length === 0) {
      throw new WorkspaceError('No project directories are allow-listed on this machine (DEVOS_ALLOWED_ROOTS)');
    }
    if (!this.allowedProjectRoots.some((r) => isPathInside(path.resolve(r), path.resolve(localPath)))) {
      throw new WorkspaceError(`Directory ${localPath} is not inside an allow-listed root`);
    }
  }

  async acquire(job: ExecutionJob, signal?: AbortSignal): Promise<Workspace> {
    const dir = this.workspaceDir(job.taskId);
    if (this.inUse.has(dir)) throw new WorkspaceError(`Workspace ${dir} is already in use`);
    if (isProtectedBranch(job.branchName, job.config.defaultBranch)) {
      throw new WorkspaceError(`Refusing to work directly on protected branch ${job.branchName}`);
    }
    this.inUse.add(dir);
    let locked = false;
    try {
      await fs.mkdir(this.root, { recursive: true });
      await this.lock(dir);
      locked = true;
      return job.mode === 'local' ? await this.prepareWorktree(job, dir, signal) : await this.prepareClone(job, dir, signal);
    } catch (e) {
      this.inUse.delete(dir);
      if (locked) await fs.rm(`${dir}.lock`, { force: true }).catch(() => undefined);
      throw e;
    }
  }

  /**
   * Cross-process lock: `<workspace>.lock` next to (not inside) the workspace,
   * created exclusively. A lock left by a dead process is taken over.
   */
  private async lock(dir: string): Promise<void> {
    const file = `${dir}.lock`;
    try {
      await fs.writeFile(file, String(process.pid), { flag: 'wx' });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const pid = Number(await fs.readFile(file, 'utf8').catch(() => 'NaN'));
    let alive = false;
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    if (alive) throw new WorkspaceError(`Workspace ${dir} is locked by process ${pid}`);
    await fs.writeFile(file, String(process.pid));
  }

  private async prepareWorktree(job: ExecutionJob, dir: string, signal?: AbortSignal): Promise<Workspace> {
    const repo = job.config.localPath;
    if (!repo) throw new WorkspaceError('Local execution needs the project localPath');
    this.assertLocalPathAllowed(repo);
    const top = await git(['rev-parse', '--show-toplevel'], { cwd: repo, signal });
    if (!isPathInside(path.resolve(top), path.resolve(repo)) && path.resolve(top) !== path.resolve(repo)) {
      throw new WorkspaceError(`${repo} is not a git repository root`);
    }
    const base = job.config.defaultBranch;
    // Prefer the remote tip so the task starts from what is on GitHub; fall back to the local branch offline.
    const fetched = await gitMaybe(['fetch', 'origin', base], { cwd: repo, signal, timeoutMs: 120_000 });
    const baseRef = fetched !== null ? `origin/${base}` : base;
    const baseSha = await git(['rev-parse', baseRef], { cwd: repo, signal });

    const existing = await fs.stat(dir).then(() => true).catch(() => false);
    if (existing) {
      // A retry of the same task: reuse the worktree only if it is ours and on the task branch.
      const branch = await gitMaybe(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, signal });
      if (branch !== job.branchName) throw new WorkspaceError(`Existing directory ${dir} is not this task's worktree`);
      const mergeBase = await git(['merge-base', 'HEAD', baseRef], { cwd: dir, signal });
      return { dir, branch: job.branchName, baseBranch: base, baseSha: mergeBase, kind: 'worktree', sourceRepo: repo };
    }

    const branchExists = (await gitMaybe(['rev-parse', '--verify', `refs/heads/${job.branchName}`], { cwd: repo, signal })) !== null;
    // Absolute path: a relative one would land inside the developer's checkout.
    const args = branchExists
      ? ['worktree', 'add', path.resolve(dir), job.branchName]
      : ['worktree', 'add', '-b', job.branchName, path.resolve(dir), baseSha];
    await git(args, { cwd: repo, signal });
    return { dir, branch: job.branchName, baseBranch: base, baseSha, kind: 'worktree', sourceRepo: repo };
  }

  private async prepareClone(job: ExecutionJob, dir: string, signal?: AbortSignal): Promise<Workspace> {
    const url = job.config.repositoryUrl;
    const isGithub = !!url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(\.git)?$/.test(url);
    const isFile = !!url && this.opts.allowFileRemotes === true && url.startsWith('file://');
    if (!url || !(isGithub || isFile)) {
      throw new WorkspaceError('Cloud execution needs an https://github.com/<owner>/<repo> repository URL');
    }
    const base = job.config.defaultBranch;
    const exists = await fs.stat(path.join(dir, '.git')).then(() => true).catch(() => false);
    if (!exists) {
      await fs.rm(dir, { recursive: true, force: true });
      await git(['clone', '--no-tags', '--branch', base, url, path.resolve(dir)], {
        cwd: this.root,
        token: job.gitToken,
        signal,
        timeoutMs: 600_000,
      });
    } else {
      await git(['fetch', 'origin', base], { cwd: dir, token: job.gitToken, signal });
    }
    const remoteBranch = await gitMaybe(['ls-remote', '--heads', 'origin', job.branchName], { cwd: dir, token: job.gitToken, signal });
    const baseSha = await git(['rev-parse', `origin/${base}`], { cwd: dir, signal });
    if (remoteBranch) {
      // Resume an earlier attempt that already pushed work.
      await git(['fetch', 'origin', job.branchName], { cwd: dir, token: job.gitToken, signal });
      await git(['checkout', '-B', job.branchName, `origin/${job.branchName}`], { cwd: dir, signal });
    } else {
      const current = await gitMaybe(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, signal });
      if (current !== job.branchName) await git(['checkout', '-B', job.branchName, baseSha], { cwd: dir, signal });
    }
    return { dir, branch: job.branchName, baseBranch: base, baseSha, kind: 'clone', token: job.gitToken };
  }

  /**
   * Remove a workspace. Worktrees are removed with plain `git worktree remove`
   * (no --force): a dirty worktree is kept so no work is lost, and the caller
   * reports it.
   */
  async release(ws: Workspace, opts: { remove: boolean }): Promise<{ removed: boolean; note?: string }> {
    this.inUse.delete(ws.dir);
    await fs.rm(`${ws.dir}.lock`, { force: true }).catch(() => undefined);
    if (!opts.remove) return { removed: false };
    if (ws.kind === 'worktree' && ws.sourceRepo) {
      const res = await gitMaybe(['worktree', 'remove', path.resolve(ws.dir)], { cwd: ws.sourceRepo });
      if (res === null) return { removed: false, note: `Worktree ${ws.dir} has changes and was kept` };
      return { removed: true };
    }
    if (!isPathInside(this.root, ws.dir)) return { removed: false, note: 'Refusing to delete outside workspace root' };
    await fs.rm(ws.dir, { recursive: true, force: true });
    return { removed: true };
  }
}
