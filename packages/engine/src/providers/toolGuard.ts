import path from 'node:path';
import { evaluateCommand, isPathInside } from '@devos/shared';

/**
 * Decides whether a tool call an agent wants to make is allowed. Pure so it can
 * be unit-tested without starting a Claude Code session.
 */
export type ToolDecision =
  | { allow: true }
  | { allow: false; reason: string; approval?: { command: string; reason: string } };

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const NETWORK_TOOLS = new Set(['WebFetch', 'WebSearch']);

/** Keys under which built-in tools carry a filesystem path. */
const PATH_KEYS = ['file_path', 'path', 'notebook_path'];

export function decideToolUse(
  tool: string,
  input: Record<string, unknown>,
  ctx: { cwd: string; writable: boolean },
): ToolDecision {
  if (NETWORK_TOOLS.has(tool)) {
    return { allow: false, reason: 'Network tools are disabled for agents: repository content must not drive web requests.' };
  }

  for (const key of PATH_KEYS) {
    const raw = input[key];
    if (typeof raw !== 'string' || !raw) continue;
    const abs = path.isAbsolute(raw) ? raw : path.join(ctx.cwd, raw);
    if (!isPathInside(ctx.cwd, path.normalize(abs))) {
      return { allow: false, reason: `Path ${raw} is outside the task workspace.` };
    }
  }

  if (READ_TOOLS.has(tool)) return { allow: true };

  if (WRITE_TOOLS.has(tool)) {
    if (!ctx.writable) return { allow: false, reason: 'This agent is read-only.' };
    const target = String(input.file_path ?? input.notebook_path ?? '');
    if (/(^|[\\/])\.git([\\/]|$)/.test(target)) return { allow: false, reason: 'Editing .git internals is not allowed.' };
    if (/(^|[\\/])\.env(\.[\w-]+)?$/.test(target) && !/\.env\.example$/.test(target)) {
      return { allow: false, reason: 'Writing .env files is not allowed; secrets are managed by the platform.' };
    }
    return { allow: true };
  }

  if (tool === 'Bash' || tool === 'PowerShell') {
    const command = String(input.command ?? '');
    const verdict = evaluateCommand(command);
    if (verdict.decision === 'allow') return { allow: true };
    if (verdict.decision === 'approval_required') {
      return {
        allow: false,
        reason: `"${command}" needs human approval (${verdict.reason}) and was not approved.`,
        approval: { command, reason: verdict.reason },
      };
    }
    return { allow: false, reason: `"${command}" is blocked: ${verdict.reason}.` };
  }

  // Sub-agents, MCP tools, skills etc. are not part of the platform's audited surface.
  return { allow: false, reason: `Tool ${tool} is not enabled for platform agents.` };
}

/** Environment variables that are safe and needed for Claude Code and dev tooling. */
const ENV_ALLOWLIST = [
  'PATH', 'Path', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'TEMP', 'TMP', 'TMPDIR', 'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'windir', 'ComSpec', 'COMSPEC',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'CommonProgramFiles', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'OS', 'LANG', 'LC_ALL', 'TERM', 'SHELL', 'USER', 'USERNAME', 'LOGNAME',
  'NODE_OPTIONS', 'npm_config_cache', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  // Claude Code credentials (the developer's own); all other secrets are withheld.
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'AWS_REGION', 'CLOUD_ML_REGION',
  'ANTHROPIC_VERTEX_PROJECT_ID',
];

export function sanitizedEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const key of ENV_ALLOWLIST) if (source[key] !== undefined) env[key] = source[key];
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'autonomous-devos/0.1.0';
  env.CI = '1'; // make test runners non-interactive
  return env;
}
