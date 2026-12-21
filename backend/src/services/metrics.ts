import { TASK_STATUSES } from '@devos/shared';
import { AgentExecution, Approval, Machine, Task } from '../models/index.js';

/**
 * Prometheus text-format execution metrics (spec §9 "Execution metrics").
 * Computed from the database on scrape; no extra dependency.
 */
export async function renderMetrics(): Promise<string> {
  const [byStatus, running, agentAgg, pending, online] = await Promise.all([
    Task.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    AgentExecution.countDocuments({ status: 'running' }),
    AgentExecution.aggregate<{ _id: { agent: string; status: string }; n: number; cost: number; ms: number; tin: number; tout: number }>([
      {
        $group: {
          _id: { agent: '$agentType', status: '$status' },
          n: { $sum: 1 },
          cost: { $sum: { $ifNull: ['$usage.costUsd', 0] } },
          ms: { $sum: { $ifNull: ['$usage.durationMs', 0] } },
          tin: { $sum: { $ifNull: ['$usage.inputTokens', 0] } },
          tout: { $sum: { $ifNull: ['$usage.outputTokens', 0] } },
        },
      },
    ]),
    Approval.countDocuments({ status: 'pending' }),
    Machine.countDocuments({ status: 'online' }),
  ]);
  const counts = new Map(byStatus.map((s) => [s._id, s.n]));
  const lines: string[] = [];
  const metric = (name: string, help: string, type: 'gauge' | 'counter') => lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);

  metric('devos_tasks', 'Tasks by status', 'gauge');
  for (const s of TASK_STATUSES) lines.push(`devos_tasks{status="${s}"} ${counts.get(s) ?? 0}`);
  metric('devos_agents_running', 'Agent sessions currently running', 'gauge');
  lines.push(`devos_agents_running ${running}`);
  metric('devos_approvals_pending', 'Pending approvals', 'gauge');
  lines.push(`devos_approvals_pending ${pending}`);
  metric('devos_machines_online', 'Local machines connected', 'gauge');
  lines.push(`devos_machines_online ${online}`);
  metric('devos_agent_runs_total', 'Agent runs by agent and result', 'counter');
  for (const a of agentAgg) lines.push(`devos_agent_runs_total{agent="${a._id.agent}",status="${a._id.status}"} ${a.n}`);
  metric('devos_agent_cost_usd_total', 'Estimated agent cost reported by Claude Code', 'counter');
  for (const a of agentAgg) lines.push(`devos_agent_cost_usd_total{agent="${a._id.agent}",status="${a._id.status}"} ${a.cost}`);
  metric('devos_agent_duration_seconds_total', 'Agent wall time', 'counter');
  for (const a of agentAgg) lines.push(`devos_agent_duration_seconds_total{agent="${a._id.agent}",status="${a._id.status}"} ${a.ms / 1000}`);
  metric('devos_agent_tokens_total', 'Tokens by direction', 'counter');
  for (const a of agentAgg) {
    lines.push(`devos_agent_tokens_total{agent="${a._id.agent}",direction="input"} ${a.tin}`);
    lines.push(`devos_agent_tokens_total{agent="${a._id.agent}",direction="output"} ${a.tout}`);
  }
  const mem = process.memoryUsage();
  metric('devos_process_resident_memory_bytes', 'API process RSS', 'gauge');
  lines.push(`devos_process_resident_memory_bytes ${mem.rss}`);
  metric('devos_process_uptime_seconds', 'API process uptime', 'gauge');
  lines.push(`devos_process_uptime_seconds ${Math.round(process.uptime())}`);
  return lines.join('\n') + '\n';
}
