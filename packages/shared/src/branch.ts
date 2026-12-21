/** Deterministic, git-safe task branch names: `devos/<slug>-<shortId>`. */
export function taskBranchName(title: string, taskId: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  const short = taskId.replace(/[^a-z0-9]/gi, '').slice(-8).toLowerCase();
  return `devos/${slug || 'task'}-${short}`;
}

/** Protected branches agents may never commit to directly. */
export function isProtectedBranch(branch: string, defaultBranch: string): boolean {
  return ['main', 'master', 'develop', 'production', 'release', defaultBranch].includes(branch);
}
