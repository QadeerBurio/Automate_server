import { Router, raw } from 'express';
import { env } from '../config/env.js';
import { Project, Task } from '../models/index.js';
import { recordActivity } from '../services/activity.js';
import { evaluateMerge } from '../orchestrator/coordinator.js';
import { logger, verifyGithubSignature } from '../utils/index.js';

/**
 * GitHub webhooks (spec §7). The signature is checked on the raw body before
 * anything is parsed; unsigned or mis-signed deliveries get 401.
 */
export function githubWebhookRouter(): Router {
  const r = Router();
  r.post('/github', raw({ type: 'application/json', limit: '5mb' }), async (req, res) => {
    if (!env.GITHUB_WEBHOOK_SECRET) return res.status(503).json({ error: 'Webhook secret not configured' });
    if (!verifyGithubSignature(env.GITHUB_WEBHOOK_SECRET, req.body as Buffer, req.header('x-hub-signature-256'))) {
      return res.status(401).json({ error: 'Invalid signature' });
    }
    const event = req.header('x-github-event') ?? 'unknown';
    const payload = JSON.parse((req.body as Buffer).toString('utf8'));
    res.status(202).json({ ok: true }); // respond fast; process after
    try {
      await handleEvent(event, payload);
    } catch (err) {
      logger.error({ err, event }, 'webhook handling failed');
    }
  });
  return r;
}

async function handleEvent(event: string, p: Record<string, any>): Promise<void> {
  const repoUrl: string | undefined = p.repository?.html_url;
  const project = repoUrl ? await Project.findOne({ repositoryUrl: { $in: [repoUrl, `${repoUrl}.git`] } }).lean() : null;
  if (!project) return;
  const log = (message: string, metadata: Record<string, unknown> = {}) =>
    recordActivity({ projectId: project._id, eventType: `github.${event}`, message, metadata });

  // Find the task a PR/check belongs to, by PR number or task branch.
  const taskFor = async (q: { prNumber?: number; branch?: string; sha?: string }) =>
    Task.findOne({
      projectId: project._id,
      $or: [
        ...(q.prNumber ? [{ pullRequestNumber: q.prNumber }] : []),
        ...(q.branch ? [{ branchName: q.branch }] : []),
        ...(q.sha ? [{ headSha: q.sha }] : []),
      ],
    }).lean();

  switch (event) {
    case 'push':
      await log(`Push to ${p.ref} (${p.commits?.length ?? 0} commits)`, { after: p.after });
      break;
    case 'pull_request': {
      await log(`PR #${p.number} ${p.action}`, { url: p.pull_request?.html_url });
      const task = await taskFor({ prNumber: p.number });
      if (task && ['synchronize', 'closed', 'reopened', 'ready_for_review'].includes(p.action)) await evaluateMerge(String(task._id));
      break;
    }
    case 'pull_request_review': {
      await log(`Review ${p.review?.state} on PR #${p.pull_request?.number} by ${p.review?.user?.login}`);
      const task = await taskFor({ prNumber: p.pull_request?.number });
      if (task) await evaluateMerge(String(task._id));
      break;
    }
    case 'workflow_run':
    case 'check_suite': {
      const run = p.workflow_run ?? p.check_suite;
      if (p.action !== 'completed') break;
      await log(`${event} ${run?.name ?? ''} ${run?.conclusion}`, { branch: run?.head_branch, sha: run?.head_sha, url: run?.html_url });
      const task = await taskFor({ branch: run?.head_branch, sha: run?.head_sha });
      if (task) await evaluateMerge(String(task._id));
      break;
    }
    case 'issues':
      if (p.action === 'opened') await log(`Issue #${p.issue?.number} opened: ${p.issue?.title}`, { url: p.issue?.html_url });
      break;
    default:
      break;
  }
}
