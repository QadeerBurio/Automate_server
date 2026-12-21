import { query, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentRunResult, UsageTotals } from '@devos/shared';
import type { AgentProvider, AgentSessionRequest } from './provider.js';
import { decideToolUse, sanitizedEnv } from './toolGuard.js';

const READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep', 'Bash'];
const WRITE_TOOLS = ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit', 'TodoWrite'];

function emptyUsage(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, durationMs: 0 };
}

function summarizeToolInput(tool: string, input: Record<string, unknown>): string {
  if (typeof input.command === 'string') return input.command.slice(0, 300);
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.pattern === 'string') return `${tool} ${input.pattern}`;
  return tool;
}

/**
 * Claude Code adapter built on the documented Claude Agent SDK `query()` API.
 *
 * Authentication is whatever Claude Code itself supports (ANTHROPIC_API_KEY or
 * an existing `claude` login); nothing here handles credentials directly.
 */
export class ClaudeCodeProvider implements AgentProvider {
  readonly name = 'claude-code';

  constructor(private readonly defaults: { model?: string; pathToClaudeCodeExecutable?: string } = {}) {}

  async run(req: AgentSessionRequest): Promise<AgentRunResult> {
    const started = Date.now();
    const usage = emptyUsage();
    const denials: string[] = [];
    const abort = new AbortController();
    const onOuterAbort = () => abort.abort();
    req.signal.addEventListener('abort', onOuterAbort, { once: true });
    const timer = setTimeout(() => abort.abort(), req.timeoutMs);

    const options: Options = {
      cwd: req.cwd,
      abortController: abort,
      model: req.model ?? this.defaults.model,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: req.systemPrompt },
      tools: req.writable ? WRITE_TOOLS : READ_ONLY_TOOLS,
      disallowedTools: ['WebFetch', 'WebSearch'],
      permissionMode: 'default',
      // Repository settings can define hooks that run commands; only load them for trusted repos.
      settingSources: req.trustRepoSettings ? ['project'] : [],
      env: sanitizedEnv(),
      maxTurns: req.maxTurns,
      maxBudgetUsd: req.maxBudgetUsd,
      persistSession: true,
      ...(req.outputSchema ? { outputFormat: { type: 'json_schema', schema: req.outputSchema } } : {}),
      ...(this.defaults.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: this.defaults.pathToClaudeCodeExecutable } : {}),
      canUseTool: async (toolName, input) => {
        const decision = decideToolUse(toolName, input, { cwd: req.cwd, writable: req.writable });
        if (!decision.allow && decision.approval && req.requestApproval) {
          req.onEvent({ type: 'approval_request', tool: toolName, ...decision.approval });
          const approved = await req.requestApproval({ tool: toolName, ...decision.approval }).catch(() => false);
          if (approved) {
            req.onEvent({ type: 'tool_use', tool: toolName, summary: `${summarizeToolInput(toolName, input)} (approved by developer)` });
            return { behavior: 'allow', updatedInput: input };
          }
        }
        if (decision.allow) {
          req.onEvent({ type: 'tool_use', tool: toolName, summary: summarizeToolInput(toolName, input) });
          return { behavior: 'allow', updatedInput: input };
        }
        denials.push(`${toolName}: ${decision.reason}`);
        req.onEvent({ type: 'tool_denied', tool: toolName, reason: decision.reason });
        return { behavior: 'deny', message: decision.reason };
      },
      stderr: (data) => {
        const line = data.trim();
        if (line) req.onEvent({ type: 'error', message: `claude stderr: ${line.slice(0, 500)}` });
      },
    };

    let sessionId: string | undefined;
    let finalText = '';
    let structured: unknown;
    let ok = false;
    let error: string | undefined;

    try {
      const q = query({ prompt: req.prompt, options });
      for await (const msg of q as AsyncIterable<SDKMessage>) {
        if (msg.type === 'system' && msg.subtype === 'init') {
          sessionId = msg.session_id;
          req.onEvent({ type: 'session_started', sessionId: msg.session_id, model: msg.model });
        } else if (msg.type === 'assistant') {
          for (const block of msg.message.content) {
            if (block.type === 'text' && block.text.trim()) req.onEvent({ type: 'text', text: block.text });
          }
          if (msg.error) req.onEvent({ type: 'error', message: `assistant error: ${msg.error}` });
        } else if (msg.type === 'result') {
          sessionId = msg.session_id;
          usage.costUsd = msg.total_cost_usd ?? 0;
          usage.inputTokens = msg.usage?.input_tokens ?? 0;
          usage.outputTokens = msg.usage?.output_tokens ?? 0;
          usage.cacheReadTokens = msg.usage?.cache_read_input_tokens ?? 0;
          usage.cacheCreationTokens = msg.usage?.cache_creation_input_tokens ?? 0;
          if (msg.subtype === 'success' && !msg.is_error) {
            ok = true;
            finalText = msg.result;
            structured = msg.structured_output;
          } else {
            error = msg.subtype === 'success' ? (msg.result || 'Claude Code reported an error') : `${msg.subtype}: ${(msg.errors ?? []).join('; ')}`;
          }
        }
      }
    } catch (e) {
      error = abort.signal.aborted
        ? req.signal.aborted
          ? 'cancelled'
          : `timed out after ${Math.round(req.timeoutMs / 1000)}s`
        : e instanceof Error
          ? e.message
          : String(e);
    } finally {
      clearTimeout(timer);
      req.signal.removeEventListener('abort', onOuterAbort);
    }

    if (!ok && !error) error = 'Claude Code session ended without a result';
    if (error) req.onEvent({ type: 'error', message: error });
    usage.durationMs = Date.now() - started;
    return { agent: req.agent, ok, sessionId, text: finalText, structured, usage, error, denials };
  }
}
