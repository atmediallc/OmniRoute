import type { DecisionConfigResolution } from "./schema.ts";
import { parseModel } from "../model.ts";
import { parseAutoConfig } from "../combo/autoConfig.ts";

/** Policy uses the same exact model ids as the decision menu (all providers of an id). */
export function getDecisionOnlyModels(
  config: DecisionConfigResolution | undefined
): ReadonlySet<string> {
  if (!config?.valid) return new Set();
  // Model IDs themselves may contain slashes (including custom model IDs).
  // Preserve the exact configured ID as well as its provider-qualified form.
  return new Set(
    (config.config.decisionOnlyModels ?? []).flatMap((id) => [id, parseModel(id).model || id])
  );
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

/** Global fallback must not execute a model protected by the active Jev combo. */
export function skipDecisionOnlyGlobalFallback(
  combo: unknown,
  settings: unknown,
  log: { info: (tag: string, message: string) => void }
): boolean {
  const value = (settings as { globalFallbackModel?: unknown } | null)?.globalFallbackModel;
  const source = combo as { name?: unknown; strategy?: unknown } | null;
  if (typeof value !== "string" || !value.trim() || source?.strategy !== "auto") return false;
  const auto = parseAutoConfig(combo as never, []);
  if (auto.routingStrategy !== "decision") return false;
  // Native Jev already exhausts its authorized Steps and account fallback tail.
  // A global single-model dispatch cannot prove that same scope or its budget.
  if (auto.followSteps) {
    log.info("GLOBAL_FALLBACK", "Skipped for native Jev: recovery is confined to combo Steps");
    return true;
  }
  const models = getDecisionOnlyModels(auto.decisionConfig);
  const fallbackModel = value.trim();
  const modelId = parseModel(fallbackModel).model || fallbackModel;
  if (!models.has(modelId) && !models.has(fallbackModel)) return false;
  log.info(
    "GLOBAL_FALLBACK",
    `Skipped for decision-only model ${fallbackModel}: requires an accepted decision from combo "${String(source?.name ?? "")}"`
  );
  return true;
}
