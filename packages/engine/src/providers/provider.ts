import type { AgentRunResult, AgentType } from '@devos/shared';

/**
 * Provider adapter interface (spec §8). Claude Code is the primary
 * implementation; any other coding engine plugs in by implementing this.
 */
export interface AgentSessionRequest {
  agent: AgentType;
  /** Absolute workspace root. The provider must keep every file tool inside it. */
  cwd: string;
  systemPrompt: string;
  prompt: string;
  model?: string;
  /** Whether the agent may modify files (planning/review are read-only). */
  writable: boolean;
  /** JSON schema for a structured final answer, when the agent must return data. */
  outputSchema?: Record<string, unknown>;
  timeoutMs: number;
  maxBudgetUsd?: number;
  maxTurns?: number;
  /** Load the repository's own .claude settings/hooks. Untrusted by default. */
  trustRepoSettings: boolean;
  signal: AbortSignal;
  onEvent: (e: ProviderEvent) => void;
  /**
   * Ask a human whether a risky command may run. Resolves false on rejection
   * or timeout. Without it, such commands are denied.
   */
  requestApproval?: (r: { tool: string; command: string; reason: string }) => Promise<boolean>;
}

export type ProviderEvent =
  | { type: 'session_started'; sessionId: string; model: string }
  | { type: 'text'; text: string }
  | { type: 'tool_use'; tool: string; summary: string }
  | { type: 'tool_denied'; tool: string; reason: string }
  | { type: 'approval_request'; tool: string; command: string; reason: string }
  | { type: 'error'; message: string };

export interface AgentProvider {
  readonly name: string;
  run(req: AgentSessionRequest): Promise<AgentRunResult>;
}
