/** Native Choice mathematics. No network, model scoring or execution policy. */
import type { DecisionChoiceSuccess } from "./types.ts";

// The existing wire contract permits small rounding differences in total mass.
// Keep the returned probabilities unchanged; never repair a malformed answer.
const MASS_TOLERANCE = 0.02;
const WINNER_TOLERANCE = 1e-6;

export function validatedDecisionProbabilities(
  answer: Pick<DecisionChoiceSuccess, "probabilities">,
  options: Record<string, string>
): Record<string, number> | undefined {
  const probabilities = answer.probabilities;
  if (!probabilities || typeof probabilities !== "object" || Array.isArray(probabilities))
    return undefined;
  const entries = Object.entries(probabilities);
  if (!entries.length || entries.length !== Object.keys(options).length) return undefined;
  let sum = 0;
  let correction = 0;
  for (const [model, probability] of entries) {
    if (!Object.hasOwn(options, model) || !Number.isFinite(probability) ||
        probability < 0 || probability > 1) return undefined;
    // Compensated summation avoids accumulation error at a tolerance boundary.
    const adjusted = probability - correction;
    const next = sum + adjusted;
    correction = (next - sum) - adjusted;
    sum = next;
  }
  if (Math.abs(sum - 1) > MASS_TOLERANCE + 4 * Number.EPSILON) return undefined;
  return Object.fromEntries(entries);
}

export function validateNativeChoice(
  answer: Pick<DecisionChoiceSuccess, "choice" | "confidence" | "probabilities">,
  options: Record<string, string>
): "invalid_response" | "out_of_menu" | null {
  if (typeof answer.choice !== "string") return "invalid_response";
  if (!Object.hasOwn(options, answer.choice)) return "out_of_menu";
  if (!Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1)
    return "invalid_response";
  const probabilities = validatedDecisionProbabilities(answer, options);
  if (!probabilities) return "invalid_response";
  // A tie (including wire rounding) belongs to Jev, not to the local scorer.
  return probabilities[answer.choice] + WINNER_TOLERANCE < Math.max(...Object.values(probabilities))
    ? "invalid_response"
    : null;
}

type ModelRoute = { provider: string; model: string };

/** Group all routes of the explicit winner first, even for a rounded tie.
 * Positive alternatives follow descending probability; equal alternatives keep
 * their first menu order. Zero-mass/unlisted routes are not semantic rankings.
 */
export function buildNativeSemanticRanking(
  candidates: readonly ModelRoute[],
  probabilities: Record<string, number>,
  choice: string
): ModelRoute[] {
  const groups = new Map<string, Map<string, ModelRoute>>();
  for (const { provider, model } of candidates) {
    if (!Object.hasOwn(probabilities, model) || !(probabilities[model] > 0)) continue;
    let group = groups.get(model);
    if (!group) groups.set(model, (group = new Map()));
    if (!group.has(provider)) group.set(provider, { provider, model });
  }
  return [...groups.keys()]
    .sort((a, b) => a === b ? 0 : a === choice ? -1 : b === choice ? 1 : probabilities[b] - probabilities[a])
    .flatMap((model) => [...groups.get(model)!.values()]);
}

/** Observability only. Normalize for the entropy calculation, not for Choice. */
export function nativeChoiceDiagnostics(
  choice: string,
  probabilities: Record<string, number>
): { margin: number; entropy: number } {
  const entries = Object.entries(probabilities);
  const total = entries.reduce((sum, [, p]) => sum + p, 0);
  const runnerUp = Math.max(0, ...entries.filter(([model]) => model !== choice).map(([, p]) => p));
  const margin = (probabilities[choice] - runnerUp) / total;
  const entropy = entries.length > 1
    ? -entries.reduce((sum, [, p]) => {
        const q = p / total;
        return sum + (q > 0 ? q * Math.log(q) : 0);
      }, 0) / Math.log(entries.length)
    : 0;
  return { margin, entropy: Math.max(0, Math.min(1, entropy)) };
}
