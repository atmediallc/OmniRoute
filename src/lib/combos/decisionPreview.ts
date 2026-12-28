/**
 * Combo-builder preview for the `decision` auto-router (adapted from #18555).
 *
 * Without a prompt it builds the same menu and generated descriptions the router sends at
 * request time, so the builder can show them as placeholders: no decider, no credential
 * read, no fetch. With a prompt it runs one decision with the unsaved settings, behind the
 * same COMBO_DECISION_ROUTER_ENABLED flag as live routing. A `combo-model` decision only
 * exists inside a live request (it runs through the combo's own dispatcher), so the preview
 * skips it.
 */
import { parseModel } from "@omniroute/open-sse/services/model.ts";
import { getModePack, isAdaptiveCodingPack, resolveModePackWeights } from "@omniroute/open-sse/services/autoCombo/modePacks.ts";
import { normalizeScoringWeights, type ScoringWeights, type ProviderCandidate } from "@omniroute/open-sse/services/autoCombo/scoring.ts";
import { adaptiveDecisionHint, adaptiveFallbackPool, buildAdaptiveSignals, classifyTaskRisk } from "@omniroute/open-sse/services/decision/adaptiveRouting.ts";
import {
  costKey,
  resolvePoolCosts,
  type PricingLookup,
  type TokenPricing,
} from "@omniroute/open-sse/services/combo/candidateCost.ts";
import { DECISION_ROUTER_FLAG } from "@omniroute/open-sse/services/autoCombo/decisionStrategy.ts";
import {
  createDeciderForConfig,
  type DecisionRoutingContext,
} from "@omniroute/open-sse/services/decision/factory.ts";
import {
  extractDecisionUserText,
  buildDecisionMenu,
  describeDecisionMenu,
} from "@omniroute/open-sse/services/decision/menu.ts";
import { assessedMenu, composeJevDecision, decisionMethod, effectiveChoice } from "@omniroute/open-sse/services/decision/compositeRouting.ts";
import { MAX_ASSESSED_MODELS } from "@omniroute/open-sse/services/decision/jevAssessment.ts";
import { classifyTaskPhase } from "@omniroute/open-sse/services/decision/taskPhase.ts";
import {
  buildSemanticRanking,
  phaseDecisionInstructions,
  decisionRejectionReason,
  validatedDecisionProbabilities,
} from "@omniroute/open-sse/services/decision/policy.ts";
import {
  getModelContextLimitForModelString,
  providerSupportsEmulatedToolCalling,
} from "@omniroute/open-sse/services/combo/comboStructure.ts";
import { supportsToolCalling } from "@omniroute/open-sse/services/modelCapabilities.ts";
import { estimateCandidateCost } from "@omniroute/open-sse/services/combo/candidateBudget.ts";
import { orderByStrategyRanking } from "@omniroute/open-sse/services/combo/strategyRankingOrder.ts";
import type { DecisionRoutingConfig } from "@omniroute/open-sse/services/decision/schema.ts";
import type {
  Decider,
  DecisionChoiceFailure,
} from "@omniroute/open-sse/services/decision/types.ts";
import { isRegisteredFeatureFlagEnabled } from "@omniroute/open-sse/utils/registeredFeatureFlag.ts";

export interface DecisionPreviewInput {
  decision?: DecisionRoutingConfig;
  modePack?: string;
  weights?: ScoringWeights;
  /** Combo step model strings (`provider/model`). */
  models: string[];
  prompt?: string;
  scenario?: DecisionPreviewScenario;
}

export interface DecisionPreviewScenario {
  estimatedInputTokens: number;
  requiresTools: boolean;
  budgetCap?: number;
}

export interface DecisionSimulation {
  candidates: Array<{
    modelStr: string;
    model: string;
    contextLimit: number | null;
    estimatedCost: number;
    excluded: Array<"tools" | "context" | "budget">;
    decisionOnly: boolean;
    pricingSource?: "catalog" | "unknown";
    localScore?: number;
    policyScores?: Record<string, number>;
  }>;
  /** Static admissible tail, not a prediction of live Rules/account scoring. */
  fallbackOrder: string[];
  liveChecksRequired: true;
  taskPhase?: string;
  taskRisk?: string;
}

/** `reason` is log-safe: never a URL, key, prompt or upstream body. */
export interface DecisionPreviewTest {
  status: "selected" | "fallback" | "skipped" | "failed";
  reason?: string;
  httpStatus?: number;
  choice?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
  backendModel?: string;
  latencyMs?: number;
  rawChoice?: string;
  assessment?: import("@omniroute/open-sse/services/decision/types.ts").JevAssessment;
  composite?: import("@omniroute/open-sse/services/decision/types.ts").DecisionChoiceSuccess["composite"];
  usage?: { inputTokens: number; outputTokens: number };
}

export interface DecisionPreviewResult {
  /** Unique model ids in step order, capped like the request-time menu. */
  menu: string[];
  /** Generated text per menu entry, ignoring operator descriptions. */
  generated: Record<string, string>;
  test?: DecisionPreviewTest;
  simulation?: DecisionSimulation;
}

export interface DecisionPreviewDeps {
  getPricing: PricingLookup;
  isEnabled?: () => boolean;
  createDecider?: (config: DecisionRoutingConfig, context: DecisionRoutingContext) => Decider;
  contextLimit?: typeof getModelContextLimitForModelString;
  supportsTools?: typeof supportsToolCalling;
  supportsEmulatedTools?: typeof providerSupportsEmulatedToolCalling;
}

export async function buildDecisionPreview(
  input: DecisionPreviewInput,
  deps: DecisionPreviewDeps
): Promise<DecisionPreviewResult> {
  // Same provider/model split the auto-combo candidate builder uses.
  const targets = input.models.map((modelStr) => {
    const parsed = parseModel(modelStr);
    return {
      provider: parsed.provider || parsed.providerAlias || "unknown",
      model: parsed.model || modelStr,
      modelStr,
    };
  });
  const pricingProfiles = new Map<string, TokenPricing>();
  const costs = await resolvePoolCosts(targets, deps.getPricing, pricingProfiles);
  const allCandidates = targets.map((target) => ({
    ...target,
    costPer1MTokens: costs.get(costKey(target.provider, target.model)) ?? Number.NaN,
    tokenPricing: pricingProfiles.get(costKey(target.provider, target.model)),
    pricingSource: pricingProfiles.has(costKey(target.provider, target.model)) ? "catalog" as const : "unknown" as const,
  }));
  const scenario = input.scenario;
  const adaptive = isAdaptiveCodingPack(input.modePack);
  const method = input.decision ? decisionMethod(input.decision) : "choice";
  const adaptivePolicy = adaptive || method === "multi";
  const config = input.decision && (adaptive || method === "multi") && input.decision.phaseAware === undefined
    ? { ...input.decision, phaseAware: true } : input.decision;
  const state = extractDecisionUserText({ input: input.prompt ?? "" }) ?? "";
  const phase = config?.phaseAware && state ? classifyTaskPhase(state) : undefined;
  const risk = classifyTaskRisk(state, phase);
  const weights = normalizeScoringWeights(
    resolveModePackWeights(input.modePack, input.weights)
  );
  const scoringContext = { taskType: "coding", weights, estimatedInputTokens: scenario?.estimatedInputTokens };
  // Preview cannot know live eligibility, account health, quota or cache affinity.
  // Neutral placeholders compare the policy weights without inventing telemetry.
  const staticCandidates = (items: typeof allCandidates): ProviderCandidate[] => items.map((item) => ({
    ...item, quotaRemaining: 50, quotaTotal: 100, circuitBreakerState: "CLOSED",
    p95LatencyMs: 1000, latencyStdDev: 0, errorRate: 0.5, cacheAffinity: 0,
  }));
  const restricted = new Set(input.decision?.decisionOnlyModels ?? []);
  const simulation: DecisionSimulation | undefined = scenario
    ? {
        candidates: allCandidates.map((candidate) => {
          const contextLimit = (deps.contextLimit ?? getModelContextLimitForModelString)(candidate.modelStr) ?? null;
          const estimatedCost = estimateCandidateCost(candidate, scenario.estimatedInputTokens);
          const excluded: DecisionSimulation["candidates"][number]["excluded"] = [];
          if (scenario.requiresTools &&
              !(deps.supportsTools ?? supportsToolCalling)(candidate.modelStr) &&
              !(deps.supportsEmulatedTools ?? providerSupportsEmulatedToolCalling)(candidate.provider)) excluded.push("tools");
          if (contextLimit !== null && contextLimit < scenario.estimatedInputTokens) excluded.push("context");
          if (scenario.budgetCap !== undefined && estimatedCost > scenario.budgetCap) excluded.push("budget");
          return { modelStr: candidate.modelStr, model: candidate.model, contextLimit, estimatedCost, excluded, decisionOnly: restricted.has(candidate.model), pricingSource: candidate.pricingSource };
        }),
        fallbackOrder: [],
        liveChecksRequired: true,
        ...(phase ? { taskPhase: phase } : {}),
        ...(adaptivePolicy ? { taskRisk: risk } : {}),
      }
    : undefined;
  const candidates = simulation
    ? allCandidates.filter((_, index) => simulation.candidates[index].excluded.length === 0)
    : allCandidates;
  const signals = adaptive || method !== "choice" ? buildAdaptiveSignals(staticCandidates(candidates), scoringContext, [], Date.now(), phase) : [];
  if (simulation) {
    const ordinary = candidates.filter((candidate) => !restricted.has(candidate.model));
    const economy = input.decision?.economyModel;
    simulation.fallbackOrder = [...new Set([
      ...ordinary.filter((candidate) => candidate.model === economy),
      ...ordinary.filter((candidate) => candidate.model !== economy),
    ].map((candidate) => candidate.modelStr))];
    if (adaptivePolicy && config) {
      const ordinarySignals = buildAdaptiveSignals(staticCandidates(ordinary), scoringContext, [], Date.now(), phase);
      const preferred = adaptiveFallbackPool(ordinarySignals, config, risk, phase);
      const keys = new Set(preferred.map((candidate) => costKey(candidate.provider, candidate.model)));
      simulation.fallbackOrder = [...new Set([
        ...ordinary.filter((candidate) => keys.has(costKey(candidate.provider, candidate.model))),
        ...ordinary.filter((candidate) => !keys.has(costKey(candidate.provider, candidate.model))),
      ].map((candidate) => candidate.modelStr))];
      const comparison = ["quality-cost-economy", "quality-cost-balanced", "quality-cost-quality"].map((pack) => ({
        pack,
        scores: buildAdaptiveSignals(staticCandidates(candidates), {
          ...scoringContext, weights: getModePack(pack),
        }, [], Date.now(), phase),
      }));
      for (const entry of simulation.candidates) {
        if (entry.excluded.length) continue;
        const target = candidates.find((candidate) => candidate.modelStr === entry.modelStr);
        if (!target) continue;
        const same = (candidate: ProviderCandidate) => candidate.provider === target.provider && candidate.model === target.model;
        entry.localScore = signals.find((signal) => same(signal.candidate))?.score;
        entry.policyScores = Object.fromEntries(comparison.flatMap(({ pack, scores }) => {
          const match = scores.find((signal) => same(signal.candidate));
          return match ? [[pack, match.score]] : [];
        }));
      }
    }
  }
  const menu = config && method === "multi" ? assessedMenu(signals, config) : buildDecisionMenu(candidates, input.decision?.maxCandidates);
  const generated = describeDecisionMenu(menu, candidates, undefined);
  const prompt = input.prompt?.trim();
  const base = { menu, generated, ...(simulation ? { simulation } : {}) };
  if (!prompt) return base;

  const skipped = (reason: string) => ({ ...base, test: { status: "skipped", reason } });
  const isEnabled = deps.isEnabled ?? (() => isRegisteredFeatureFlagEnabled(DECISION_ROUTER_FLAG));
  if (!isEnabled()) return skipped("disabled") as DecisionPreviewResult;
  if (!config) return skipped("not_configured") as DecisionPreviewResult;
  if (config.decider === "combo-model")
    return skipped("live_request_only") as DecisionPreviewResult;
  if (menu.length < 2) return skipped(menu.length ? "single_option" : "no_eligible_candidates") as DecisionPreviewResult;

  const createDecider = deps.createDecider ?? createDeciderForConfig;
  const decide = createDecider(config, {
    config: { valid: true, config },
    apiKeyAllowedConnections: null,
  });
  const decisionOptions = describeDecisionMenu(menu, candidates, config.descriptions, config.includeModelCosts ?? adaptive);
  const baseInstructions = phaseDecisionInstructions(config, {
    estimatedInputTokens: scenario?.estimatedInputTokens, requestHasTools: scenario?.requiresTools,
  }, phase, decisionOptions);
  const rawResult = await decide({
    state,
    options: decisionOptions,
    instructions: adaptive || method === "multi" ? [baseInstructions, adaptiveDecisionHint(signals, decisionOptions, risk, scoringContext)].filter(Boolean).join(" ") : baseInstructions,
    ...(method !== "choice" && menu.length <= MAX_ASSESSED_MODELS ? { assessment: { phase, structured: method === "multi", ...(config.contextAware ? { estimatedInputTokens: scenario?.estimatedInputTokens, requestHasTools: scenario?.requiresTools } : {}) } } : {}),
  });
  const result = composeJevDecision(rawResult, decisionOptions, config, signals, weights, risk);
  if (!result.ok) {
    // `strict: false` does not narrow the `ok` union, so name the failure variant.
    const failure = result as DecisionChoiceFailure;
    return {
      ...base,
      test: {
        status: "failed",
        reason: failure.reason,
        ...(typeof failure.status === "number" ? { httpStatus: failure.status } : {}),
      },
    };
  }
  const rejected = decisionRejectionReason(result, decisionOptions, config.minConfidence, config);
  const selected = rejected ? undefined : effectiveChoice(result);
  if (simulation && !rejected && selected) {
    const probabilities = config.semanticFailover ? validatedDecisionProbabilities(result, decisionOptions) : undefined;
    const ranked = orderByStrategyRanking(candidates, probabilities ? buildSemanticRanking(candidates, probabilities) : undefined);
    // Preserve the accepted model as the head. Other protected IDs never enter the tail.
    simulation.fallbackOrder = [...new Set([
      ...ranked.filter((candidate) => candidate.model === selected),
      ...ranked.filter((candidate) => candidate.model !== selected && !restricted.has(candidate.model)),
    ].map((candidate) => candidate.modelStr))];
  }
  return {
    ...base,
    test: {
      status: rejected === "low_confidence" ? "fallback" : rejected ? "failed" : "selected",
      ...(rejected ? { reason: rejected } : {}),
      ...(selected ? { choice: selected } : {}),
      rawChoice: result.choice,
      composite: result.composite,
      assessment: result.assessment,
      usage: result.usage,
      confidence: result.confidence,
      probabilities: result.probabilities,
      ...(result.backendModel ? { backendModel: result.backendModel } : {}),
      latencyMs: result.latencyMs,
    },
  };
}
