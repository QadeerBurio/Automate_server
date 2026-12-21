import { z } from 'zod';
import { AGENT_TYPES, type ReviewResult, type TaskPlan } from '@devos/shared';

/**
 * Structured outputs for the planning and review agents. The JSON schema is
 * handed to Claude Code (`outputFormat`), and the zod schema re-validates the
 * result before the platform trusts it.
 */
export const PlanSchema = z.object({
  summary: z.string().min(1),
  steps: z
    .array(
      z.object({
        id: z.string().min(1),
        title: z.string().min(1),
        agent: z.enum(AGENT_TYPES),
        description: z.string(),
        dependsOn: z.array(z.string()),
      }),
    )
    .min(1),
  expectedFiles: z.array(z.string()),
  acceptanceCriteria: z.array(z.string()).min(1),
  testingRequirements: z.array(z.string()),
  complexity: z.enum(['low', 'medium', 'high']),
  risk: z.enum(['low', 'medium', 'high']),
  risks: z.array(z.string()),
});

export const ReviewSchema = z.object({
  verdict: z.enum(['pass', 'fail']),
  summary: z.string(),
  requirementsMet: z.boolean(),
  findings: z.array(
    z.object({
      severity: z.enum(['critical', 'major', 'minor', 'info']),
      category: z.string(),
      file: z.string().optional(),
      line: z.number().int().optional(),
      message: z.string(),
    }),
  ),
});

/**
 * Claude Code validates --json-schema with a draft-07 validator, which rejects
 * zod's default draft 2020-12 $schema tag. Emit draft-07 and drop the tag.
 */
function cliJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>;
  return rest;
}
export const planJsonSchema = cliJsonSchema(PlanSchema);
export const reviewJsonSchema = cliJsonSchema(ReviewSchema);

/** Parse structured output, falling back to a JSON block in the final text. */
function parseStructured<T>(schema: z.ZodType<T>, structured: unknown, text: string): T {
  if (structured !== undefined && structured !== null) return schema.parse(structured);
  const match = text.match(/```(?:json)?\s*([\s\S]*?)```/) ?? text.match(/(\{[\s\S]*\})/);
  if (!match) throw new Error('Agent returned no structured output');
  return schema.parse(JSON.parse(match[1]));
}

export function parsePlan(structured: unknown, text: string): TaskPlan {
  return parseStructured(PlanSchema, structured, text);
}

export function parseReview(structured: unknown, text: string): ReviewResult {
  const r = parseStructured(ReviewSchema, structured, text);
  // A "pass" verdict with a critical finding is contradictory: the finding wins.
  const critical = r.findings.some((f) => f.severity === 'critical');
  return { ...r, verdict: critical || !r.requirementsMet ? 'fail' : r.verdict };
}
