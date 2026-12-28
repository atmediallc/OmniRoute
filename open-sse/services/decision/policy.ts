/** Shared acceptance and optional semantic ordering for live routing and preview. */
import type { ProviderCandidate } from "../autoCombo/scoring.ts";
import type { RoutingContext, RoutingDecision } from "../autoCombo/routerStrategy.ts";
import {
  DEFAULT_DECISION_INSTRUCTIONS,
  type DecisionChoiceFailure,
  type DecisionChoiceResult,
  type DecisionChoiceSuccess,
} from "./types.ts";

export function decisionRejectionReason(
  result: DecisionChoiceResult,
  options: Record<string, string>,
  minConfidence: number | undefined
): string | null {
  if (!result.ok) return (result as DecisionChoiceFailure).reason;
  const answer = result as DecisionChoiceSuccess;
  if (!Object.prototype.hasOwnProperty.call(options, answer.choice)) return "out_of_menu";
  if (!Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) {
    return "invalid_response";
  }
  return minConfidence !== undefined && answer.confidence < minConfidence ? "low_confidence" : null;
}

/** Partial or malformed distributions must not affect fallback ordering. */
export function validatedDecisionProbabilities(
  answer: DecisionChoiceSuccess,
  options: Record<string, string>
): Record<string, number> | undefined {
  const entries = Object.entries(answer.probabilities ?? {});
  if (
    entries.length !== Object.keys(options).length ||
    entries.some(
      ([model, p]) =>
        !Object.prototype.hasOwnProperty.call(options, model) ||
        !Number.isFinite(p) ||
        p < 0 ||
        p > 1
    ) ||
    Math.abs(entries.reduce((sum, [, p]) => sum + p, 0) - 1) > 0.02
  ) {
    return undefined;
  }
  return Object.fromEntries(entries);
}

/** Rank positive-probability model alternatives; unranked targets keep the existing tail. */
export function buildSemanticRanking(
  candidates: Pick<ProviderCandidate, "provider" | "model">[],
  probabilities: Record<string, number>
): NonNullable<RoutingDecision["ranking"]> {
  if (Object.values(probabilities).filter((value) => value > 0).length < 2) return [];
  const unique = new Map<string, { provider: string; model: string }>();
  for (const { provider, model } of candidates) {
    if ((probabilities[model] ?? 0) > 0) {
      unique.set(JSON.stringify([provider, model]), { provider, model });
    }
  }
  return [...unique.values()].sort((a, b) => probabilities[b.model] - probabilities[a.model]);
}

/** No request content, system prompt, tool results or account identity is included. */
export function decisionInstructions(
  enabled: boolean | undefined,
  context: Partial<Pick<RoutingContext, "taskType" | "estimatedInputTokens" | "requestHasTools">>
): string | undefined {
  if (!enabled) return undefined;
  const hints: string[] = [];
  const tokens = context.estimatedInputTokens;
  if (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0) {
    hints.push(`Estimated input tokens: ${Math.round(tokens)}.`);
  }
  if (typeof context.requestHasTools === "boolean") {
    hints.push(`Tool calling required: ${context.requestHasTools ? "yes" : "no"}.`);
  }
  if (context.taskType === "coding" || context.taskType === "analysis") {
    hints.push(`Task classification hint: ${context.taskType}.`);
  }
  return hints.length ? `${DEFAULT_DECISION_INSTRUCTIONS} ${hints.join(" ")}` : undefined;
}
