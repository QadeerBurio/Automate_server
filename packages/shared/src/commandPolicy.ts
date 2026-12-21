/**
 * Shell command policy (spec §14 "Command execution restrictions").
 *
 * Used in two places:
 *  - the engine's `canUseTool` hook, which vets every Bash call Claude Code
 *    wants to make inside a workspace;
 *  - the test/build runner, which only runs commands configured on the project.
 *
 * The policy is deny-first: destructive or escaping patterns are refused even
 * when they appear inside an otherwise allowed command line.
 */

export type CommandVerdict =
  | { decision: 'allow' }
  | { decision: 'deny'; reason: string }
  | { decision: 'approval_required'; reason: string };

interface Rule {
  pattern: RegExp;
  reason: string;
}

/** Always refused: no approval can unlock these inside an agent session. */
const DENY_RULES: Rule[] = [
  { pattern: /\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|\s-f\b|\s\+\S)/i, reason: 'force push is never allowed' },
  { pattern: /\bgit\s+push\b/i, reason: 'agents may not push; the platform pushes the task branch itself' },
  { pattern: /\bgit\s+(?:remote\s+(?:add|set-url|remove)|config\s+--global)\b/i, reason: 'changing git remotes or global config is not allowed' },
  { pattern: /\bgit\s+(?:checkout|switch)\s+(?:main|master)\b/i, reason: 'agents stay on their task branch' },
  { pattern: /\bgit\s+(?:merge|rebase)\b/i, reason: 'merging is done by the platform after checks' },
  { pattern: /\bgit\s+branch\s+-D\b/i, reason: 'deleting branches is not allowed' },
  { pattern: /\b(?:curl|wget|iwr|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*(?:sh|bash|pwsh|powershell|iex|node|python)\b/i, reason: 'piping downloads into an interpreter is not allowed' },
  { pattern: /\b(?:shutdown|reboot|mkfs|format\s+[a-z]:|diskpart|bcdedit)\b/i, reason: 'system-level command' },
  { pattern: /\b(?:reg\s+(?:add|delete)|Set-ItemProperty\s+-Path\s+HK|schtasks\s+\/create|sc\s+(?:create|delete|config))\b/i, reason: 'system configuration change' },
  { pattern: /(?:^|[\s;&|])(?:sudo|runas|su)\s/i, reason: 'privilege escalation' },
  { pattern: /\b(?:printenv|env)\s*(?:$|\|)|\bGet-ChildItem\s+env:|\bset\s*$/im, reason: 'dumping environment variables can leak secrets' },
  { pattern: /(?:\.ssh[\\/]|id_rsa|id_ed25519|\.aws[\\/]credentials|\.npmrc|\.git-credentials|\.netrc)/i, reason: 'access to credential files' },
  { pattern: /\b(?:npm|pnpm|yarn)\s+publish\b/i, reason: 'publishing packages is not allowed' },
  { pattern: /\b(?:vercel|netlify|railway|fly|heroku|eas\s+submit|firebase\s+deploy)\b[^\n]*\b(?:deploy|up|submit|--prod)\b/i, reason: 'deployments need the approval workflow, not an agent shell' },
];

/** Allowed only with an explicit human approval. */
const APPROVAL_RULES: Rule[] = [
  { pattern: /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\b/i, reason: 'recursive force delete' },
  { pattern: /\b(?:Remove-Item|rd|rmdir)\b[^\n]*(?:-Recurse|\/s)\b/i, reason: 'recursive delete' },
  { pattern: /\bdel\b[^\n]*\/s\b/i, reason: 'recursive delete' },
  { pattern: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s|restore\s+\.)/i, reason: 'discards work in the workspace' },
  { pattern: /\b(?:drop\s+(?:database|table|collection)|dropDatabase\(|truncate\s+table|db\.\w+\.drop\(|deleteMany\(\s*\{\s*\}\s*\))/i, reason: 'destructive database operation' },
  { pattern: /\b(?:prisma\s+migrate\s+(?:deploy|reset)|knex\s+migrate:latest|sequelize\s+db:migrate)\b[^\n]*(?:prod|production)/i, reason: 'production schema change' },
  { pattern: /\b(?:chmod\s+-R\s+777|icacls\b[^\n]*\/grant\s+Everyone)/i, reason: 'weakens file permissions' },
];

export function evaluateCommand(command: string): CommandVerdict {
  const cmd = command.trim();
  if (!cmd) return { decision: 'deny', reason: 'empty command' };
  for (const rule of DENY_RULES) if (rule.pattern.test(cmd)) return { decision: 'deny', reason: rule.reason };
  for (const rule of APPROVAL_RULES) if (rule.pattern.test(cmd)) return { decision: 'approval_required', reason: rule.reason };
  return { decision: 'allow' };
}

/**
 * Whether `target` lies inside `root` (both absolute). Used to keep file tools
 * inside the task workspace. Case-insensitive on Windows-style paths.
 */
export function isPathInside(root: string, target: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const windows = /^[a-zA-Z]:/.test(root) || /^[a-zA-Z]:/.test(target);
  let r = norm(root);
  let t = norm(target);
  if (windows) {
    r = r.toLowerCase();
    t = t.toLowerCase();
  }
  // Reject traversal segments outright instead of trying to resolve them here.
  if (t.split('/').includes('..')) return false;
  return t === r || t.startsWith(r + '/');
}
