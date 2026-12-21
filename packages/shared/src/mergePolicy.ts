/**
 * Merge eligibility (spec §6 step 9). Pure function: the backend gathers the
 * facts from GitHub and the task record, this decides. Every blocker is
 * reported so the dashboard can show why a merge did not happen.
 */

export type MergeMode = 'manual' | 'automatic';

export interface MergeFacts {
  mode: MergeMode;
  testsPassed: boolean;
  buildPassed: boolean;
  reviewPassed: boolean;
  unresolvedCriticalIssues: number;
  /** GitHub combined check state for the PR head commit. */
  ciState: 'success' | 'pending' | 'failure' | 'none';
  /** Whether the project requires CI to be green (no CI configured => false). */
  requireCi: boolean;
  /** GitHub `mergeable` (null while GitHub is still computing). */
  mergeable: boolean | null;
  /** GitHub `mergeable_state`, e.g. clean, blocked, behind, dirty, unstable. */
  mergeableState: string;
  /** Human approval recorded on the platform for merge_default_branch. */
  platformApprovalGranted: boolean;
  /** Approved reviews on GitHub vs the number the project requires. */
  approvingReviews: number;
  requiredApprovingReviews: number;
}

export interface MergeDecision {
  eligible: boolean;
  blockers: string[];
}

export function evaluateMergeEligibility(f: MergeFacts): MergeDecision {
  const blockers: string[] = [];
  if (!f.testsPassed) blockers.push('Required tests have not passed');
  if (!f.buildPassed) blockers.push('Build has not passed');
  if (!f.reviewPassed) blockers.push('Code review did not pass');
  if (f.unresolvedCriticalIssues > 0) blockers.push(`${f.unresolvedCriticalIssues} unresolved critical issue(s)`);
  if (f.requireCi && f.ciState !== 'success') blockers.push(`CI is ${f.ciState}`);
  if (f.mergeable === null) blockers.push('GitHub is still computing mergeability');
  else if (!f.mergeable) blockers.push('Pull request has merge conflicts');
  // "blocked" means branch protection is not satisfied; never bypass it.
  if (['blocked', 'dirty', 'behind', 'draft'].includes(f.mergeableState)) {
    blockers.push(`GitHub reports mergeable_state=${f.mergeableState}`);
  }
  if (f.approvingReviews < f.requiredApprovingReviews) {
    blockers.push(`Needs ${f.requiredApprovingReviews} approving review(s), has ${f.approvingReviews}`);
  }
  if (f.mode === 'manual' && !f.platformApprovalGranted) blockers.push('Waiting for developer approval');
  return { eligible: blockers.length === 0, blockers };
}
