import type { DecisionConfigResolution } from "./schema.ts";

/** Policy uses the same exact model ids as the decision menu (all providers of an id). */
export function getDecisionOnlyModels(
  config: DecisionConfigResolution | undefined
): ReadonlySet<string> {
  return new Set(config?.valid ? config.config.decisionOnlyModels ?? [] : []);
}

/** A protected model can enter the dispatch pool only through an accepted decision. */
export function isDecisionModelAllowed(
  model: string,
  decisionOnly: ReadonlySet<string>,
  acceptedModel?: string
): boolean {
  return !decisionOnly.has(model) || model === acceptedModel;
}

export function ordinaryDecisionCandidates<T extends { model: string }>(
  candidates: readonly T[],
  decisionOnly: ReadonlySet<string>
): T[] {
  return candidates.filter((candidate) => isDecisionModelAllowed(candidate.model, decisionOnly));
}
