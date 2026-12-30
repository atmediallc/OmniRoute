/** Client-safe Task Intelligence configuration shared by the dashboard and runtime. */
import { z } from "zod";

export const analysisModelIdSchema = z.string().trim().min(3).max(300).regex(/^[^/\s]+\/[^\s]+$/);

export const taskIntelligenceConfigSchema = z.object({
  mode: z.enum(["local", "hybrid", "semantic"]),
  model: analysisModelIdSchema.optional(),
  /** Explicit opt-in to send bounded human instruction text to another provider. */
  includeGoalText: z.boolean().optional(),
  minConfidence: z.number().min(0.5).max(0.99).optional(),
  timeoutMs: z.number().int().min(500).max(5000).optional(),
}).strict();

export type TaskIntelligenceConfig = z.infer<typeof taskIntelligenceConfigSchema>;
export const TASK_INTELLIGENCE_DEFAULTS = { minConfidence: 0.85, timeoutMs: 1500 } as const;
