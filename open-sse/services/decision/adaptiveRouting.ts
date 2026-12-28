/**
 * Opt-in quality/cost signals for the existing semantic router. No new LLM,
 * no account identity or request content sent in the hints, no budget overrides.
 * Observed operational quality is never promoted to semantic task success.
 */
import { scorePool, calculateScore, normalizeScoringWeights, type ProviderCandidate, type ScoringFactors } from "../autoCombo/scoring.ts";
import { estimateCatalogRequestCost } from "../combo/candidateCost.ts";
import { getTaskFitness } from "../autoCombo/taskFitness.ts";
import type { RoutingContext } from "../autoCombo/routerStrategy.ts";
import { getProviderQuality } from "../routing/quality.ts";
import { recentRoutingEvents } from "../routing/index.ts";
import type { RoutingEvent } from "../routing/events.ts";
import type { DecisionRoutingConfig } from "./schema.ts";
import type { TaskPhase } from "./taskPhase.ts";

export type TaskRisk = "routine" | "elevated" | "unknown";

export function classifyTaskRisk(text: string, phase: TaskPhase | undefined): TaskRisk {
  const value = text.slice(0, 8000);
  if (/\b(security|seguridad|vulnerab\w*|concurren\w*|race condition|atomic\w*|idempot\w*|production|producci[oó]n|irreversib\w*|data loss|p[eé]rdida de datos|payment|pagos|financial|financier\w*|authentication|autenticaci[oó]n|cryptograph\w*|cifrado)\b/i.test(value)) return "elevated";
  if (phase === "architecture" || phase === "planning" || phase === "review" || phase === "debugging") return "elevated";
  if (phase === "routine" || phase === "testing") return "routine";
  if (phase === "implementation" && /\b(simple|small|routine|localized|sencill\w*|pequeñ\w*|rutinari\w*|localizad\w*)\b/i.test(value)) return "routine";
  return "unknown";
}

export interface ObservedCost {
  usd: number;
  samples: number;
}

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Estimate from recent comparable successful calls on the SAME connection.
 * Missing, zero/flat-rate and incomplete pricing are not free inference.
 * Historical cost may reflect cache discounts when present in the source event.
 */
export function estimateObservedCost(
  candidate: Pick<ProviderCandidate, "provider" | "model" | "connectionId">,
  inputTokens: number | undefined,
  events: readonly RoutingEvent[],
  now = Date.now()
): ObservedCost | undefined {
  if (!finitePositive(inputTokens) || !candidate.connectionId) return undefined;
  const comparable = events.filter((event) =>
    event.provider === candidate.provider && event.model === candidate.model &&
    event.connectionId === candidate.connectionId &&
    event.outcome === "success" && event.finishReason !== "length" &&
    event.ts <= now && event.ts >= now - 30 * 60_000 &&
    finitePositive(event.inputTokens) && event.inputTokens >= inputTokens / 2 &&
    event.inputTokens <= inputTokens * 2 && finitePositive(event.outputTokens) &&
    finitePositive(event.cost) && event.retries === 0 && !event.fallbackUsed
  ).slice(0, 30);
  if (comparable.length < 5) return undefined;
  // Compare whole-request costs, not output/cache charges scaled as input.
  const costs = comparable.map((event) => event.cost!).sort((a, b) => a - b);
  const mid = Math.floor(costs.length / 2);
  const usd = costs.length % 2 ? costs[mid] : (costs[mid - 1] + costs[mid]) / 2;
  return finitePositive(usd) ? { usd, samples: costs.length } : undefined;
}

/** Comparable account history estimates output length; no tool content is read. */
function estimateRequestCost(
  candidate: ProviderCandidate,
  tokens: number | undefined,
  events: readonly RoutingEvent[],
  now: number,
  observedCost: ObservedCost | undefined
): AdaptiveSignals["estimatedCost"] {
  if (!finitePositive(tokens)) return undefined;
  const outputHistory = candidate.connectionId ? events
    .filter(event =>
      event.provider === candidate.provider && event.model === candidate.model &&
      event.connectionId === candidate.connectionId && event.ts <= now &&
      event.ts >= now - 30 * 60_000 && event.outcome === "success" &&
      event.finishReason !== "length" && event.retries === 0 && !event.fallbackUsed &&
      finitePositive(event.outputTokens) && finitePositive(event.inputTokens) &&
      event.inputTokens >= tokens / 2 && event.inputTokens <= tokens * 2
    )
    .slice(0, 30).map(event => event.outputTokens!).sort((a, b) => a - b) : [];
  const outputEstimate = outputHistory.length >= 5
    ? outputHistory[Math.floor(outputHistory.length / 2)]
    : Math.min(4096, Math.max(256, Math.ceil(tokens * 0.05)));
  const catalogCost = estimateCatalogRequestCost(candidate.tokenPricing, tokens, outputEstimate);
  if (observedCost && ((candidate.cacheAffinity ?? 0) >= 0.5 || catalogCost === undefined)) {
    return { usd: observedCost.usd, source: "observed" };
  }
  return catalogCost === undefined ? undefined : { usd: catalogCost, source: "catalog" };
}

export interface AdaptiveSignals {
  candidate: ProviderCandidate;
  semantic?: number;
  semanticConfidence?: number;
  operational?: number;
  observedCost?: ObservedCost;
  estimatedCost?: { usd: number; source: "observed" | "catalog" };
  score: number;
  factors?: ScoringFactors;
}

type AdaptiveContext = Pick<RoutingContext, "taskType" | "weights" | "manifestHint" | "estimatedInputTokens">;

/** The existing weighted scorer remains the only score calculation. */
export function buildAdaptiveSignals(
  candidates: ProviderCandidate[],
  context: AdaptiveContext,
  events: readonly RoutingEvent[] = recentRoutingEvents(500),
  now = Date.now(),
  phase?: TaskPhase
): AdaptiveSignals[] {
  const values = candidates.map((candidate) => {
    const quality = getProviderQuality(candidate.provider, candidate.model, phase);
    const hasSemantic = typeof quality.semantic === "number" &&
      Number.isFinite(quality.semantic) && typeof quality.semanticConfidence === "number" &&
      quality.semanticConfidence > 0;
    const semantic = hasSemantic ? quality.semantic! : undefined;
    const confidence = hasSemantic ? quality.semanticConfidence! : undefined;
    const observedCost = estimateObservedCost(candidate, context.estimatedInputTokens, events, now);
    const tokens = context.estimatedInputTokens;
    const estimatedCost = estimateRequestCost(candidate, tokens, events, now, observedCost);
    return {
      candidate,
      semantic,
      semanticConfidence: confidence,
      operational: quality.samples > 0 ? quality.operational : undefined,
      observedCost,
      estimatedCost,
    };
  });
  // Known estimates share USD/request units; unknown estimates receive only a
  // neutral local score, never a fabricated quote. Budget gates stay unchanged.
  const known = values.flatMap(value=>value.estimatedCost ? [value.estimatedCost.usd] : []).sort((a,b)=>a-b);
  const neutral = known.length ? known[Math.floor(known.length / 2)] : undefined;
  const useEstimates = neutral !== undefined && finitePositive(context.estimatedInputTokens);
  const projected = values.map((value) => ({
    ...value.candidate,
    quality: value.semantic === undefined ? 0.5 : 0.5 + value.semanticConfidence! * (value.semantic - 0.5),
    ...(useEstimates ? { costPer1MTokens: (value.estimatedCost?.usd ?? neutral!) * 1_000_000 / context.estimatedInputTokens! } : {}),
  }));
  const weights = normalizeScoringWeights(context.weights);
  const scored = scorePool(projected, context.taskType, weights, getTaskFitness, context.manifestHint);
  const scores = new Map(scored.map((entry) => [JSON.stringify([entry.provider, entry.model, entry.connectionId]), entry]));
  return values.map(value => {
    const { provider, model, connectionId, pricingSource } = value.candidate;
    const entry = scores.get(JSON.stringify([provider, model, connectionId]));
    if (!entry) return { ...value, score: 0 };
    // The original cost factor is scaled by pool maximum, not median rank.
    // Explicitly make unknown estimates neutral rather than treating imputed
    // median costs as measured or assuming a missing price is free.
    const unknown = useEstimates ? !value.estimatedCost : pricingSource === "unknown";
    const factors = unknown ? { ...entry.factors, costInv: 0.5 } : entry.factors;
    return { ...value, factors, score: calculateScore(factors, weights) };
  }).sort((a, b) => b.score - a.score);
}

const rounded = (value: number) => Number(value.toFixed(3));
export function adaptiveDecisionHint(
  signals: readonly AdaptiveSignals[],
  options: Record<string, string>,
  risk: TaskRisk,
  context: AdaptiveContext
): string {
  const weights = normalizeScoringWeights(context.weights);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const entry of signals) {
    const model = entry.candidate.model;
    if (seen.has(model) || !Object.hasOwn(options, model)) continue;
    seen.add(model);
    const quality = entry.semantic === undefined ? "unknown" : rounded(entry.semantic);
    const cost = entry.estimatedCost ? "$" + Number(entry.estimatedCost.usd.toPrecision(3)) + " (" + entry.estimatedCost.source + ")" : "unknown";
    const operational = entry.operational === undefined ? "unknown" : rounded(entry.operational);
    lines.push(JSON.stringify(model) + ": local score " + rounded(entry.score) +
      ", semantic quality " + quality + ", operational reliability " + operational + ", estimated request cost " + cost);
    if (lines.length >= 50) break;
  }
  return "Quality/cost policy. Task risk: " + risk +
    ". Weights (relative, not traffic shares): quality " + rounded(weights.quality ?? 0) +
    ", cost " + rounded(weights.costInv) + ", task fit " + rounded(weights.taskFit) +
    ", reliability " + rounded(weights.reliability ?? 0) + ", cache affinity " + rounded(weights.cacheAffinity ?? 0) +
    ". Choose the least costly adequate model; prefer reliable reasoning on risky work. " +
    "Return to ordinary execution when the current phase permits. Local scores are soft hints, not probabilities. " +
    "Unknown quality/cost is not zero; operational success does not establish correctness. " +
    lines.join("; ");
}

/** A failed decision never authorizes a decision-only candidate. Caller supplies ordinary pool. */
export function adaptiveFallbackPool(
  signals: readonly AdaptiveSignals[],
  config: DecisionRoutingConfig,
  risk: TaskRisk,
  phase?: TaskPhase
): ProviderCandidate[] {
  const restricted = new Set(config.decisionOnlyModels ?? []);
  const ordinary = signals.filter((entry) => !restricted.has(entry.candidate.model));
  const healthy = ordinary.filter((entry) => entry.candidate.circuitBreakerState !== "OPEN");
  const pool = healthy.length ? healthy : ordinary;
  const preferred = (entry: AdaptiveSignals) => entry.semantic === undefined || entry.semanticConfidence! < 0.5 || entry.semantic >= 0.35;
  const adequate = pool.filter(preferred);
  let eligible = adequate.length ? adequate : pool;
  if (risk === "elevated") {
    const strategicPhase = phase === "architecture" || phase === "planning" || phase === "review";
    const strategic = eligible.filter((entry) => entry.candidate.model === config.strategicModel && preferred(entry));
    const advanced = eligible.filter((entry) => {
      const role = config.modelRoles?.[entry.candidate.model];
      return (role === "advanced" || role === "large-scale" || entry.candidate.model === config.strategicModel) && preferred(entry);
    });
    if (strategicPhase && strategic.length) eligible = strategic;
    else if (advanced.length) eligible = advanced;
  }
  const best = eligible[0];
  if (!best) return [];
  // Economy may win a near-tie on routine tasks; it never blindly overrides
  // a materially stronger quality/cost score or a known poor semantic result.
  const economy = risk === "routine" ? eligible.find((entry) =>
    entry.candidate.model === config.economyModel && preferred(entry) && best.score - entry.score <= 0.05) : undefined;
  const chosen = economy ?? best;
  return eligible.filter((entry) => entry.candidate.model === chosen.candidate.model).map((entry) => entry.candidate);
}
