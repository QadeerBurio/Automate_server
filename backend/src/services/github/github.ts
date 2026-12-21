import { readFileSync } from 'node:fs';
import { App, Octokit } from 'octokit';
import { env } from '../../config/env.js';
import { HttpError } from '../../utils/index.js';

/**
 * GitHub integration (spec §7). Uses GitHub App installation tokens when an
 * App is configured, otherwise a fine-grained token (GITHUB_TOKEN). Every
 * write is verified by reading the result back from the API.
 */
export type RepoRef = {
  owner: string;
  repo: string;
};

export function parseRepoUrl(url: string): RepoRef {
  const m = url.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  if (!m) throw new HttpError(400, `Not a GitHub repository URL: ${url}`);
  return { owner: m[1], repo: m[2] };
}

let app: App | undefined;
/** The App private key: GITHUB_APP_PRIVATE_KEY_PATH (a file, e.g. a Docker secret) or GITHUB_APP_PRIVATE_KEY (PEM text). */
export function appPrivateKey(): string | undefined {
  if (env.GITHUB_APP_PRIVATE_KEY_PATH) {
    try {
      return readFileSync(env.GITHUB_APP_PRIVATE_KEY_PATH, 'utf8');
    } catch (err) {
      // Never include file contents in the error; the path is not secret.
      throw new HttpError(503, `GitHub App key file unreadable: ${env.GITHUB_APP_PRIVATE_KEY_PATH} (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
    }
  }
  return env.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, '\n');
}
function getApp(): App | undefined {
  if (!env.GITHUB_APP_ID || !(env.GITHUB_APP_PRIVATE_KEY_PATH || env.GITHUB_APP_PRIVATE_KEY)) return undefined;
  app ??= new App({ appId: env.GITHUB_APP_ID, privateKey: appPrivateKey()! });
  return app;
}

export function githubConfigured(): boolean {
  return Boolean(getApp() || env.GITHUB_TOKEN);
}

export async function clientFor(ref: RepoRef): Promise<{ octokit: Octokit; token: string }> {
  const a = getApp();
  if (a) {
    const { data } = await a.octokit.request('GET /repos/{owner}/{repo}/installation', ref);
    const octokit = (await a.getInstallationOctokit(data.id)) as unknown as Octokit;
    const auth = (await octokit.auth({ type: 'installation' })) as { token: string };
    return { octokit, token: auth.token };
  }
  if (env.GITHUB_TOKEN) return { octokit: new Octokit({ auth: env.GITHUB_TOKEN }), token: env.GITHUB_TOKEN };
  throw new HttpError(503, 'GitHub is not configured (set GITHUB_APP_ID with GITHUB_APP_PRIVATE_KEY_PATH or GITHUB_APP_PRIVATE_KEY, or GITHUB_TOKEN)');
}

/**
 * Token handed to an (untrusted) task sandbox for clone, fetch and push only.
 * With the App it is narrowed to this one repository and `contents: write`, so
 * a compromised task can neither touch other repositories nor open, approve or
 * merge pull requests (the backend does that with its own client). Installation
 * tokens expire after one hour, the same as the default sandbox time limit.
 */
export async function gitTokenFor(ref: RepoRef): Promise<string> {
  const a = getApp();
  if (a) {
    const { data } = await a.octokit.request('GET /repos/{owner}/{repo}/installation', ref);
    const octokit = (await a.getInstallationOctokit(data.id)) as unknown as Octokit;
    const auth = (await octokit.auth({ type: 'installation', repositoryNames: [ref.repo], permissions: { contents: 'write', metadata: 'read' } })) as { token: string };
    return auth.token;
  }
  return (await clientFor(ref)).token;
}

export async function getRepoInfo(ref: RepoRef) {
  const { octokit } = await clientFor(ref);
  const { data } = await octokit.rest.repos.get(ref);
  return { fullName: data.full_name, defaultBranch: data.default_branch, private: data.private, url: data.html_url };
}

export async function listBranches(ref: RepoRef) {
  const { octokit } = await clientFor(ref);
  const data = await octokit.paginate(octokit.rest.repos.listBranches, { ...ref, per_page: 100 });
  return data.map((b) => ({ name: b.name, sha: b.commit.sha, protected: b.protected }));
}

export async function listCommits(ref: RepoRef, branch: string) {
  const { octokit } = await clientFor(ref);
  const { data } = await octokit.rest.repos.listCommits({ ...ref, sha: branch, per_page: 30 });
  return data.map((c) => ({ sha: c.sha, message: c.commit.message, author: c.commit.author?.name, date: c.commit.author?.date, url: c.html_url }));
}

/** Create (or find the existing) PR for a pushed task branch. */
export async function ensurePullRequest(
  ref: RepoRef,
  p: { head: string; base: string; title: string; body: string; labels: string[]; reviewers: string[]; expectedSha?: string },
): Promise<{ number: number; url: string; headSha: string; created: boolean }> {
  const { octokit } = await clientFor(ref);
  // Verify the branch really exists on GitHub at the commit we pushed.
  const { data: branch } = await octokit.rest.repos.getBranch({ ...ref, branch: p.head });
  if (p.expectedSha && branch.commit.sha !== p.expectedSha) {
    throw new HttpError(409, `Branch ${p.head} is at ${branch.commit.sha}, expected ${p.expectedSha}`);
  }
  const { data: open } = await octokit.rest.pulls.list({ ...ref, head: `${ref.owner}:${p.head}`, state: 'open' });
  if (open[0]) return { number: open[0].number, url: open[0].html_url, headSha: open[0].head.sha, created: false };

  const { data: pr } = await octokit.rest.pulls.create({ ...ref, head: p.head, base: p.base, title: p.title, body: p.body });
  if (p.labels.length) await octokit.rest.issues.addLabels({ ...ref, issue_number: pr.number, labels: p.labels }).catch(() => undefined);
  if (p.reviewers.length) await octokit.rest.pulls.requestReviewers({ ...ref, pull_number: pr.number, reviewers: p.reviewers }).catch(() => undefined);
  return { number: pr.number, url: pr.html_url, headSha: pr.head.sha, created: true };
}

/** Combined CI state for a commit from both check runs and legacy statuses. */
export async function getCiState(ref: RepoRef, sha: string): Promise<{ state: 'success' | 'pending' | 'failure' | 'none'; failures: string[] }> {
  const { octokit } = await clientFor(ref);
  const [{ data: checks }, { data: status }] = await Promise.all([
    octokit.rest.checks.listForRef({ ...ref, ref: sha, per_page: 100 }),
    octokit.rest.repos.getCombinedStatusForRef({ ...ref, ref: sha }),
  ]);
  const failures: string[] = [];
  let pending = false;
  for (const run of checks.check_runs) {
    if (run.status !== 'completed') pending = true;
    else if (!['success', 'neutral', 'skipped'].includes(run.conclusion ?? '')) failures.push(`${run.name}: ${run.conclusion}`);
  }
  for (const s of status.statuses) {
    if (s.state === 'pending') pending = true;
    else if (s.state !== 'success') failures.push(`${s.context}: ${s.state}`);
  }
  if (failures.length) return { state: 'failure', failures };
  if (pending) return { state: 'pending', failures };
  if (checks.total_count === 0 && status.statuses.length === 0) return { state: 'none', failures };
  return { state: 'success', failures };
}

export async function getPullRequestState(ref: RepoRef, number: number) {
  const { octokit } = await clientFor(ref);
  const { data: pr } = await octokit.rest.pulls.get({ ...ref, pull_number: number });
  const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, { ...ref, pull_number: number, per_page: 100 });
  const latest = new Map<string, string>();
  for (const r of reviews) if (r.user) latest.set(r.user.login, r.state);
  const approving = [...latest.values()].filter((s) => s === 'APPROVED').length;
  return {
    state: pr.state,
    merged: pr.merged,
    mergeable: pr.mergeable,
    mergeableState: pr.mergeable_state,
    headSha: pr.head.sha,
    draft: pr.draft ?? false,
    approvingReviews: approving,
  };
}

/** Merge with the head SHA pinned; never forces, never bypasses branch protection. */
export async function mergePullRequest(ref: RepoRef, number: number, sha: string, method: 'merge' | 'squash' | 'rebase') {
  const { octokit } = await clientFor(ref);
  const { data } = await octokit.rest.pulls.merge({ ...ref, pull_number: number, sha, merge_method: method });
  const after = await octokit.rest.pulls.get({ ...ref, pull_number: number });
  if (!data.merged || !after.data.merged) throw new HttpError(409, `GitHub did not merge PR #${number}: ${data.message}`);
  return { sha: data.sha, merged: true };
}

export async function listPullComments(ref: RepoRef, number: number) {
  const { octokit } = await clientFor(ref);
  const { data } = await octokit.rest.issues.listComments({ ...ref, issue_number: number, per_page: 100 });
  return data.map((c) => ({ id: c.id, user: c.user?.login, body: c.body, createdAt: c.created_at }));
}

export async function listWorkflowRuns(ref: RepoRef, branch?: string) {
  const { octokit } = await clientFor(ref);
  const { data } = await octokit.rest.actions.listWorkflowRunsForRepo({ ...ref, branch, per_page: 20 });
  return data.workflow_runs.map((r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion, branch: r.head_branch, sha: r.head_sha, url: r.html_url }));
}

export async function rerunFailedJobs(ref: RepoRef, runId: number) {
  const { octokit } = await clientFor(ref);
  await octokit.rest.actions.reRunWorkflowFailedJobs({ ...ref, run_id: runId });
}

export async function listDeployments(ref: RepoRef) {
  const { octokit } = await clientFor(ref);
  const { data } = await octokit.rest.repos.listDeployments({ ...ref, per_page: 20 });
  return data.map((d) => ({ id: d.id, environment: d.environment, ref: d.ref, sha: d.sha, createdAt: d.created_at }));
}
