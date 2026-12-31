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
import { resolveModePackWeights } from "@omniroute/open-sse/services/autoCombo/modePacks.ts";
import {
  normalizeScoringWeights,
  type ScoringWeights,
} from "@omniroute/open-sse/services/autoCombo/scoring.ts";
import {
  costKey,
  resolvePoolCosts,
  type PricingLookup,
  type TokenPricing,
} from "@omniroute/open-sse/services/combo/candidateCost.ts";
import { DECISION_ROUTER_FLAG } from "@omniroute/open-sse/services/autoCombo/decisionStrategy.ts";
import { DecisionSingleFlight } from "@omniroute/open-sse/services/decision/singleFlight.ts";
import { clampDecisionTimeout } from "@omniroute/open-sse/services/decision/config.ts";
import {
  createDeciderForConfig,
  type DecisionRoutingContext,
} from "@omniroute/open-sse/services/decision/factory.ts";
import {
  extractDecisionUserTurn,
  buildDecisionMenu,
  describeDecisionMenu,
} from "@omniroute/open-sse/services/decision/menu.ts";
import { analyzeTaskPhase } from "@omniroute/open-sse/services/decision/taskPhase.ts";
import { buildNativeSemanticRanking } from "@omniroute/open-sse/services/decision/choiceMath.ts";
import {
  collectNativeContextLimits,
  contextFit,
  positiveContextLimit,
  withNativeContextEvidence,
  type ContextFit,
} from "@omniroute/open-sse/services/decision/nativeContextEvidence.ts";
import { getDecisionOnlyModels } from "@omniroute/open-sse/services/decision/modelPolicy.ts";
import {
  buildSemanticRanking,
  phaseDecisionInstructions,
  effectiveDecisionConfig,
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
    contextAdvisory?: ContextFit;
    estimatedCost: number;
    excluded: Array<"tools" | "context" | "budget">;
    decisionOnly: boolean;
    pricingSource?: "catalog" | "unknown";
  }>;
  /** Static admissible tail, not a prediction of live Rules/account scoring. */
  fallbackOrder: string[];
  liveChecksRequired: true;
  taskPhase?: string;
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
  usage?: { inputTokens: number; outputTokens: number };
}

export interface DecisionPreviewResult {
  /** All configured canonical direct-model ids, independent of the decision limit. */
  configuredModels: string[];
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

// Preview has its own capacity, so dashboard tests cannot consume live routing slots.
const nativePreviewFlights = new DecisionSingleFlight();

export async function buildDecisionPreview(
  input: DecisionPreviewInput,
  deps: DecisionPreviewDeps
): Promise<DecisionPreviewResult> {
  // Same provider/model split the auto-combo candidate builder uses.
  const modelStrings = input.scenario ? input.models : [...new Set(input.models)];
  const targets = modelStrings.map((modelStr) => {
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
    catalogPricing: pricingProfiles.get(costKey(target.provider, target.model)),
    pricingSource: pricingProfiles.has(costKey(target.provider, target.model))
      ? ("catalog" as const)
      : ("unknown" as const),
  }));
  const scenario = input.scenario;
  const config = input.decision ? effectiveDecisionConfig(input.decision) : undefined;
  const previewBody = { input: input.prompt ?? "" };
  const turn = extractDecisionUserTurn(previewBody);
  const state = turn?.state ?? "";
  // The prompt-only preview has no agent continuation; use the same goal
  // classifier as live routing rather than a divergent text-only heuristic.
  const phaseSignal = config?.phaseAware && state
    ? analyzeTaskPhase(previewBody, turn, config.decider === "systemone")
    : undefined;
  const phase = phaseSignal?.phase;
  const weights = normalizeScoringWeights(resolveModePackWeights(input.modePack, input.weights));
  const restricted = getDecisionOnlyModels(config ? { valid: true, config } : undefined);
  // Native preview shares the live projection. It cannot certify translated
  // payload fit, account capacity or a combo window not supplied in the scenario.
  const native = config?.decider === "systemone";
  const nativeLimits = native && scenario
    ? await collectNativeContextLimits(
        buildDecisionMenu(allCandidates, input.decision?.maxCandidates, config),
        allCandidates,
        {},
        deps.contextLimit ? {
          lookup: async ({ provider, model }) => ({
            window: positiveContextLimit(deps.contextLimit?.(`${provider}/${model}`)),
            input: null,
          }),
        } : {}
      )
    : new Map();
  const simulation: DecisionSimulation | undefined = scenario
    ? {
        candidates: allCandidates.map((candidate) => {
          const declared = nativeLimits.get(candidate.model);
          const contextLimit = native
            ? declared?.window ?? null
            : (deps.contextLimit ?? getModelContextLimitForModelString)(candidate.modelStr) ?? null;
          // Match the runtime's budget estimate, including neutral imputation.
          // pricingSource separately marks unknown catalog prices for display.
          const estimatedCost = estimateCandidateCost(candidate, scenario.estimatedInputTokens);
          const excluded: DecisionSimulation["candidates"][number]["excluded"] = [];
          if (
            scenario.requiresTools &&
            !(deps.supportsTools ?? supportsToolCalling)(candidate.modelStr) &&
            !(deps.supportsEmulatedTools ?? providerSupportsEmulatedToolCalling)(candidate.provider)
          )
            excluded.push("tools");
          if (!native && contextLimit !== null && contextLimit < scenario.estimatedInputTokens)
            excluded.push("context");
          if (
            scenario.budgetCap !== undefined &&
            estimatedCost > scenario.budgetCap
          )
            excluded.push("budget");
          return {
            modelStr: candidate.modelStr,
            model: candidate.model,
            contextLimit,
            ...(native && { contextAdvisory: contextFit(declared, scenario.estimatedInputTokens) }),
            estimatedCost,
            excluded,
            decisionOnly: restricted.has(candidate.model),
            pricingSource: candidate.pricingSource,
          };
        }),
        fallbackOrder: [],
        liveChecksRequired: true,
        ...(phase ? { taskPhase: phase } : {}),
      }
    : undefined;
  const candidates = simulation
    ? allCandidates.filter((_, index) => simulation.candidates[index].excluded.length === 0)
    : allCandidates;
  if (simulation) {
    simulation.fallbackOrder = [
      ...new Set(
        candidates
          .filter((candidate) => !restricted.has(candidate.model))
          .map((candidate) => candidate.modelStr)
      ),
    ];
  }
  const menu = buildDecisionMenu(candidates, input.decision?.maxCandidates, config);
  const generated = describeDecisionMenu(menu, candidates, undefined);
  const prompt = input.prompt?.trim();
  const configuredModels = [...new Set(targets.map((target) => target.model))];
  const base = { configuredModels, menu, generated, ...(simulation ? { simulation } : {}) };
  if (!prompt) return base;

  const skipped = (reason: string) => ({ ...base, test: { status: "skipped", reason } });
  const isEnabled = deps.isEnabled ?? (() => isRegisteredFeatureFlagEnabled(DECISION_ROUTER_FLAG));
  if (!isEnabled()) return skipped("disabled") as DecisionPreviewResult;
  if (!config) return skipped("not_configured") as DecisionPreviewResult;
  if (config.decider === "combo-model")
    return skipped("live_request_only") as DecisionPreviewResult;
  if (menu.length < 2 && !(config.decider === "systemone" && menu.length === 1 && restricted.has(menu[0])))
    return skipped(
      menu.length ? "single_option" : "no_eligible_candidates"
    ) as DecisionPreviewResult;

  const createDecider = deps.createDecider ?? createDeciderForConfig;
  const decide = (request: Parameters<Decider>[0]) =>
    createDecider(config, {
      config: { valid: true, config },
      apiKeyAllowedConnections: null,
    })(request);
  const descriptions = describeDecisionMenu(
    menu,
    candidates,
    config.descriptions,
    config.includeModelCosts,
    native
  );
  const decisionOptions = native
    ? withNativeContextEvidence(descriptions, nativeLimits, scenario?.estimatedInputTokens)
    : descriptions;
  const instructions = phaseDecisionInstructions(
    config,
    {
      estimatedInputTokens: scenario?.estimatedInputTokens,
      requestHasTools: scenario?.requiresTools,
    },
    phase,
    decisionOptions,
    weights,
    false,
    phaseSignal?.lastKnownPhase,
    phaseSignal?.activity
  );
  const request = { state, options: decisionOptions, instructions };
  const result =
    config.decider === "systemone"
      ? (await nativePreviewFlights.run(
          Symbol(),
          undefined,
          clampDecisionTimeout(config.timeoutMs),
          (signal) => decide({ ...request, signal })
        )).result
      : await decide(request);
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
  const selected = rejected ? undefined : result.choice;
  if (simulation && !rejected && selected) {
    const probabilities = config.semanticFailover
      ? validatedDecisionProbabilities(result, decisionOptions)
      : undefined;
    const ranked = orderByStrategyRanking(
      candidates,
      probabilities
        ? native
          ? buildNativeSemanticRanking(candidates, probabilities, selected)
          : buildSemanticRanking(candidates, probabilities)
        : undefined
    );
    // Preserve the accepted model as the head. Other protected IDs never enter the tail.
    simulation.fallbackOrder = [
      ...new Set(
        [
          ...ranked.filter((candidate) => candidate.model === selected),
          ...ranked.filter(
            (candidate) => candidate.model !== selected && !restricted.has(candidate.model)
          ),
        ].map((candidate) => candidate.modelStr)
      ),
    ];
  }
  return {
    ...base,
    test: {
      status: rejected === "low_confidence" ? "fallback" : rejected ? "failed" : "selected",
      ...(rejected ? { reason: rejected } : {}),
      ...(selected ? { choice: selected } : {}),
      usage: result.usage,
      confidence: result.confidence,
      probabilities: result.probabilities,
      ...(result.backendModel ? { backendModel: result.backendModel } : {}),
      latencyMs: result.latencyMs,
    },
  };
}
