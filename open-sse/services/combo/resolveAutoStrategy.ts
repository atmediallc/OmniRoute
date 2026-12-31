import {
  errorResponse,
  unavailableResponse,
  errorResponseWithComboDiagnostics,
} from "../../utils/error.ts";
import { BudgetExceededError, selectProvider as selectAutoProvider } from "../autoCombo/engine.ts";
import { DEFAULT_WEIGHTS, type ScoringWeights } from "../autoCombo/scoring.ts";
import { resolveRequestModePack } from "../autoCombo/requestControls.ts";
import { selectWithStrategyAsync, type RoutingDecision } from "../autoCombo/routerStrategy.ts";
import type { TaskRecoveryFeedback } from "./attemptLoopTypes.ts";
import { getSelfHealingManager } from "../autoCombo/selfHealing.ts";
import { buildDecisionRoutingContext, type DecisionRuntime } from "../decision/factory.ts";
import {
  getDecisionOnlyModels,
  isDecisionModelAllowed,
  ordinaryDecisionCandidates,
} from "../decision/modelPolicy.ts";
import { buildComplexityRoutingHint } from "../autoCombo/complexityRouter";
import { getModePack } from "../autoCombo/modePacks.ts";
import { recordComboIntent } from "../comboMetrics.ts";
import { recordDecisionMetric } from "../decision/metrics.ts";
import { analyzeTaskPhase } from "../decision/taskPhase.ts";
import { restoreNativeRecoveryOrder } from "../decision/nativeRecoveryOrder.ts";
import { classifyWithConfig } from "../intentClassifier.ts";
import type { RoutingHint } from "../manifestAdapter";
import { parseModel } from "../model.ts";
import { supportsToolCalling } from "../modelCapabilities.ts";
import type { ResilienceSettings } from "../../../src/lib/resilience/settings";
import { parseAutoConfig, usesNativeDecision } from "./autoConfig.ts";
import { isComboEmptyPoolNoEligibleTargetsEnabled } from "./protectedPriorityStopStatus.ts";
import { dedupeTargetsByExecutionKey } from "./comboData.ts";
import { costKey } from "./candidateCost.ts";
import { createComboFamilyBudget, type ComboFamilyBudget } from "./familyRecoveryBudget.ts";
import {
  estimateCandidateCost,
  estimateCandidateInputTokens,
  filterCandidatesByBudget,
  resolveCandidateBudget,
} from "./candidateBudget.ts";
import { restoreIncomingOrder } from "./rungOrder.ts";
import { orderByStrategyRanking, type StrategyRankingEntry } from "./strategyRankingOrder.ts";
import {
  getModelContextLimitForModelString,
  providerSupportsEmulatedToolCalling,
  filterTargetsByRequestCompatibility,
  deriveRequestCompatibilityRequirements,
  describeCapabilityFilterExhaustion,
} from "./comboStructure.ts";
import { resolveOutputLimitPolicy } from "./outputLimitPolicy.ts";
import { applyContextRequirements, type ContextRequirements } from "./contextRequirements.ts";
import { hasMediaRequirements, supportsNativeVision } from "./mediaCompatibility.ts";
import { isVisionCategoryAutoRoute } from "../autoCombo/builtinCatalog.ts";
import {
  calculatePromptCacheAffinityScores,
  promptCacheTargetIdentity,
  resolveOccupancySessionKey,
} from "./promptCacheAffinity.ts";
import {
  findHeldTarget,
  normalizeStickinessMessages,
  resolveDisableSessionStickiness,
} from "./sessionStickiness.ts";
import { splitFingerprintPin } from "./fingerprintExpansion.ts";
import type { ResetWindowConfig } from "./quotaScoring.ts";
import {
  _registerExecutionCandidates,
  _unregisterExecutionCandidates,
  nextExecutionCandidateToken,
  expandAutoComboCandidatePool,
  resolveAnalysisInventoryTargets,
  extractPromptForIntent,
  getIntentConfig,
  mapIntentToTaskType,
  scoreAutoTargets,
} from "./autoStrategy.ts";
import type {
  AutoProviderCandidate,
  ComboLike,
  ComboLogger,
  ResolvedComboTarget,
} from "./types.ts";
import { normalizeAutoConnectionScope } from "./autoConnectionScope.ts";
import { firstAccountPreferenceTier, firstDecisionModelAccountTier, orderAccountPreferences } from "./accountPreferences.ts";

/**
 * Dependency-injected `buildAutoCandidates` — it lives in `combo.ts` (the host of
 * this leaf), so importing it directly would create an import cycle. Passing it
 * through `deps` keeps this module acyclic (same pattern as `buildTargetTimeoutRunner`).
 */
type BuildAutoCandidates = (
  targets: ResolvedComboTarget[],
  comboName: string,
  sessionId?: string | null,
  resetWindowConfig?: ResetWindowConfig,
  resilienceSettings?: ResilienceSettings | null,
  apiKeyAllowedConnections?: string[] | null,
  occupancySessionKey?: string | null
) => Promise<AutoProviderCandidate[]>;

export interface ResolveAutoStrategyDeps {
  orderedTargets: ResolvedComboTarget[];
  /** Token owned by the outer dispatch, before target resolution starts. */
  candidateToken?: number;
  body: Record<string, unknown>;
  combo: ComboLike;
  settings: Record<string, unknown> | null | undefined;
  sourceFormat?: string | null;
  // Index signature keeps this structurally assignable from the caller's much
  // wider `resolveComboSetupConfig()` return type — without it, TS2559 ("no
  // properties in common") fires now that `complexityAwareRouting` (the one
  // property the two types used to share) is gone (#13386).
  config: { compatFilterFailOpen?: boolean } & Record<string, unknown>;
  relayOptions?: {
    bypassProviderQuotaPolicy?: boolean;
    sessionId?: string | null;
    occupancySessionKey?: string | null;
    apiKeyId?: string | null;
    conversationId?: string | null;
    /** Per-request X-OmniRoute-Mode value (#6024/#6025). */
    mode?: string | null;
    /** Per-request X-OmniRoute-Budget value in USD (#6023). */
    budgetCap?: number | null;
    /** Per-request X-OmniRoute-Budget-Fallback value ("cheapest" | "strict") — #3470. */
    budgetFallback?: "cheapest" | "strict" | null;
  } | null;
  resilienceSettings: ResilienceSettings;
  log: ComboLogger;
  buildAutoCandidates: BuildAutoCandidates;
  apiKeyAllowedConnections?: string[] | null;
  /** Request seams for the `decision` router (signal, handleSingleModel, combos). */
  decisionRuntime?: DecisionRuntime | null;
}

export type ResolveAutoStrategyResult =
  | { earlyResponse: Response }
  | {
      orderedTargets: ResolvedComboTarget[];
      autoUsedExplicitRouter: boolean;
      decisionOwnsOrder?: boolean;
      authoritativeDecisionModel?: string;
      nativeModelOrder?: readonly string[];
      semanticRanking?: boolean;
      primaryTierKeys?: ReadonlySet<string>;
      familyRecoveryBudget?: ComboFamilyBudget;
      taskRecoveryFeedback?: TaskRecoveryFeedback;
      decisionExecutionFeedback?: (winner: ResolvedComboTarget) => void;
      /** Token owning this execution's candidate bucket; the caller releases it when done. */
      candidateToken?: number;
    };

export interface EvaluateAutoCandidatesOptions {
  targets: ResolvedComboTarget[];
  comboName: string;
  body: Record<string, unknown>;
  taskType: string;
  weights: ScoringWeights;
  sessionId?: string | null;
  occupancySessionKey?: string | null;
  resetWindowConfig?: ResetWindowConfig;
  resilienceSettings?: ResilienceSettings | null;
  manifestHint?: RoutingHint | null;
  buildAutoCandidates: BuildAutoCandidates;
  apiKeyAllowedConnections?: string[] | null;
}

export async function evaluateAutoCandidates(options: EvaluateAutoCandidatesOptions) {
  const occupancySessionKey = resolveOccupancySessionKey(options);
  const builtCandidates = await options.buildAutoCandidates(
    options.targets,
    options.comboName,
    options.sessionId,
    options.resetWindowConfig,
    options.resilienceSettings,
    options.apiKeyAllowedConnections,
    occupancySessionKey
  );
  const cacheAffinityScores = calculatePromptCacheAffinityScores(
    builtCandidates,
    options.body,
    occupancySessionKey
  );
  const candidates = builtCandidates.map((candidate) => ({
    ...candidate,
    cacheAffinity: cacheAffinityScores.get(promptCacheTargetIdentity(candidate)) ?? 0,
  }));
  const routableCandidates = candidates.filter(
    (candidate) => candidate.quotaCutoffBlocked !== true
  );
  return {
    sourceCandidates: builtCandidates,
    candidates,
    routableCandidates,
    scoredTargets: scoreAutoTargets(
      options.targets,
      routableCandidates,
      options.taskType,
      options.weights,
      options.manifestHint
    ),
  };
}

/**
 * #14313 — an auto combo whose candidate pool is already EMPTY (every target skipped by
 * cooldowns, lockouts or exhaustion before the tool pre-filter ran) used to fall into the
 * tool pre-filter and answer 400 "No target in combo X supports tool calling", a
 * capability_mismatch that describes a filter rejecting a populated pool. With the
 * COMBO_EMPTY_POOL_NO_ELIGIBLE_TARGETS_ENABLED flag on, the empty pool answers a truthful,
 * retryable 503 `no_eligible_targets` instead. Off by default (client-visible status and
 * body change); `null` keeps the legacy path.
 */
function emptyCandidatePoolResponse(poolSize: number, comboName: string): Response | null {
  if (poolSize !== 0 || !isComboEmptyPoolNoEligibleTargetsEnabled()) return null;
  return errorResponseWithComboDiagnostics(
    503,
    `No eligible targets in combo ${comboName}; the candidate pool is empty`,
    {
      poolSize: 0,
      attempted: 0,
      excluded: [],
      attemptOrder: [],
      terminalReason: "no_eligible_targets",
    },
    { code: "no_eligible_targets", type: "api_error" }
  );
}

function getSoftBudgetCandidates(candidates: AutoProviderCandidate[], candidatePool: string[]) {
  const healer = getSelfHealingManager();
  const eligible = candidates.filter(
    (candidate) =>
      (!candidatePool.length || candidatePool.includes(candidate.provider)) &&
      candidate.circuitBreakerState !== "OPEN" &&
      (candidate.circuitBreakerState === "HALF_OPEN" || !healer.isExcluded(candidate.provider))
  );
  // Match the Rules engine's recovery path when every candidate is excluded.
  return eligible.length > 0 ? eligible : candidates;
}

function resolveAutoBudgetPool(
  candidates: AutoProviderCandidate[],
  candidatePool: string[],
  accountPreferences: boolean,
  budgetCap: number | undefined,
  budgetFallback: "strict" | "cheapest" | undefined,
  estimatedInputTokens: number
) {
  const strictBudgetCap = budgetFallback === "strict" ? budgetCap : undefined;
  const softBudget = !strictBudgetCap && (budgetCap ?? 0) > 0 && candidates.length > 0;
  const restrictToRoutable = accountPreferences || Boolean(strictBudgetCap) || softBudget;
  return {
    strictBudgetCap,
    softBudget,
    restrictToRoutable,
    routableCandidates: filterCandidatesByBudget(
      softBudget && !accountPreferences
        ? getSoftBudgetCandidates(candidates, candidatePool)
        : candidates,
      restrictToRoutable ? budgetCap : undefined,
      Boolean(strictBudgetCap),
      estimatedInputTokens
    ),
  };
}

function getAutoFallbackTargets(
  targets: ResolvedComboTarget[],
  candidates: AutoProviderCandidate[],
  hasAccountPreferences: boolean,
  softBudget: boolean,
  strictBudgetCap: number | undefined,
  estimatedInputTokens: number
) {
  // The soft budget's fallback is already represented in the ranked candidates.
  // An unpinned tail can resolve to a different account or an excluded provider.
  if (hasAccountPreferences || softBudget) return [];
  if (!strictBudgetCap) return targets;

  // Preserve the strict budget's existing unpinned fallback by provider and model.
  const affordableModels = new Set(
    candidates
      .filter(
        (candidate) => estimateCandidateCost(candidate, estimatedInputTokens) <= strictBudgetCap
      )
      .map((candidate) => costKey(candidate.provider, candidate.modelStr))
  );
  return targets.filter((target) =>
    affordableModels.has(costKey(target.provider, target.modelStr))
  );
}

/**
 * The candidate already serving this conversation, or null when the draw is free to pick: a new
 * conversation, stickiness turned off, or an account that cannot serve this caller's next turn.
 */
async function findHeldCandidate(
  deps: ResolveAutoStrategyDeps,
  targets: ResolvedComboTarget[],
  candidates: AutoProviderCandidate[]
): Promise<AutoProviderCandidate | null> {
  const { body, combo, config, settings, relayOptions } = deps;
  if (resolveDisableSessionStickiness(config, settings)) return null;
  const target = await findHeldTarget(targets, normalizeStickinessMessages(body), combo.name, {
    sessionKey: relayOptions?.occupancySessionKey,
    callerScope: relayOptions?.apiKeyId,
  });
  if (!target) return null;
  const account = target.connectionId ?? target.stickyPreferredConnectionId ?? "";
  const keyScope = normalizeAutoConnectionScope(deps.apiKeyAllowedConnections);
  if (keyScope && !keyScope.has(splitFingerprintPin(account)?.realConnectionId ?? account)) {
    return null;
  }
  // A step that names no account becomes one candidate per account, with the account in its key.
  const keys = [target.executionKey, `${target.executionKey}@${account}`];
  return (
    candidates.find(
      (candidate) =>
        keys.includes(candidate.executionKey) && candidate.circuitBreakerState !== "OPEN"
    ) ?? null
  );
}

/**
 * Resolve target ordering for the `auto` combo strategy.
 *
 * Extracted verbatim from `handleComboChat`'s auto-strategy branch (now selected by the
 * `ordering: "auto"` trait in strategyRegistry.ts):
 * tool-calling + context-window pre-filters, intent classification, candidate
 * building (quota cutoff), explicit-router vs rules selection, complexity-aware
 * scoring and final dedup ordering. Behavior is byte-identical to the previous
 * inline block; the two `return unavailableResponse(...)` exits become
 * `{ earlyResponse }` so the host can decide to return them, and the mutated
 * `orderedTargets` / `autoUsedExplicitRouter` are returned instead of closed over.
 */
export async function resolveAutoStrategyOrder(
  deps: ResolveAutoStrategyDeps
): Promise<ResolveAutoStrategyResult> {
  const {
    body,
    combo,
    settings,
    config,
    relayOptions,
    resilienceSettings,
    log,
    buildAutoCandidates,
  } = deps;
  let orderedTargets = deps.orderedTargets;
  let autoUsedExplicitRouter = false;
  let decisionOwnsOrder = false;
  let authoritativeDecisionModel: string | undefined;
  let nativeModelOrder: readonly string[] | undefined;
  let semanticRanking = false;
  let primaryTierKeys: ReadonlySet<string> | undefined;
  let taskRecoveryFeedback: TaskRecoveryFeedback | undefined;
  let decisionExecutionFeedback: ((winner: ResolvedComboTarget) => void) | undefined;

  const nativeDecision = usesNativeDecision(parseAutoConfig(combo, orderedTargets));
  const mediaRequirements = deriveRequestCompatibilityRequirements(body);
  const requestHasTools = nativeDecision
    ? mediaRequirements.requiresTools
    : Array.isArray(body?.tools) && body.tools.length > 0;
  let eligibleTargets = [...orderedTargets];
  const compatFilterFailOpen =
    config?.compatFilterFailOpen === true ||
    (settings as { compatFilterFailOpen?: unknown } | null | undefined)?.compatFilterFailOpen ===
      true;

  if (requestHasTools) {
    // #14313 (opt-in, COMBO_EMPTY_POOL_NO_ELIGIBLE_TARGETS_ENABLED): an empty pool is
    // not a tool-calling mismatch. Off by default: the pool falls into the pre-filter
    // below and answers the legacy 400 capability_mismatch exactly as before.
    const emptyPoolResponse = emptyCandidatePoolResponse(eligibleTargets.length, combo.name);
    if (emptyPoolResponse) return { earlyResponse: emptyPoolResponse };
    // Keep #5240 prompt-emulation providers (toolCalling:"emulated") even when
    // registry/capability rows honestly report toolCalling:false.
    const filtered = eligibleTargets.filter(
      (target) =>
        supportsToolCalling(target.modelStr) || providerSupportsEmulatedToolCalling(target.provider)
    );
    if (filtered.length > 0) {
      const excluded = eligibleTargets.filter((target) => !filtered.includes(target));
      if (excluded.length) {
        log.info(
          "COMBO",
          `Auto strategy: tool compatibility excluded ${excluded.map((target) => target.modelStr).join(", ")}`
        );
      }
      eligibleTargets = filtered;
    } else if (compatFilterFailOpen) {
      log.warn(
        "COMBO",
        "Auto strategy: all candidates filtered by tool-calling policy, falling back to full pool (compatFilterFailOpen)"
      );
    } else {
      // #8488: fail closed with an explicit compatibility error instead of
      // re-admitting tool-incapable targets.
      const toolCount = Array.isArray(body.tools) ? body.tools.length : 0;
      return {
        earlyResponse: errorResponseWithComboDiagnostics(
          400,
          `No target in combo ${combo.name} supports tool calling; request carried ${toolCount} tools`,
          {
            poolSize: eligibleTargets.length,
            attempted: 0,
            excluded: eligibleTargets.map((target) => ({
              provider: target.provider,
              model: target.modelStr,
              reason: "tools",
            })),
            attemptOrder: [],
            terminalReason: "capability_mismatch",
          },
          { code: "capability_mismatch", type: "invalid_request_error" }
        ),
      };
    }
  }

  // Context-window pre-filter (#1808). The legacy strategy keeps its historic
  // approximate exclusion. Native Choice uses the shared compatibility gate
  // below (context estimates are advisory), plus concrete per-model hints.
  // Do not discard a viable native candidate before alias resolution, output
  // reservation, calibration or the actual execution gate have run.
  const estimatedInputTokens = nativeDecision
    ? mediaRequirements.estimatedInputTokens
    : estimateCandidateInputTokens(body.messages);
  if (!nativeDecision && estimatedInputTokens > 0) {
    const filteredByContext = eligibleTargets.filter((target) => {
      const limit = getModelContextLimitForModelString(target.modelStr);
      if (limit === null || limit === undefined) return true; // unknown — include to be safe
      return limit >= estimatedInputTokens;
    });
    if (filteredByContext.length > 0) {
      log.debug?.(
        "COMBO",
        `Auto strategy: context-window filter kept ${filteredByContext.length}/${eligibleTargets.length} candidates (est. ${estimatedInputTokens} tokens)`
      );
      const excluded = eligibleTargets.filter((target) => !filteredByContext.includes(target));
      if (excluded.length) {
        log.info(
          "COMBO",
          `Auto strategy: context compatibility excluded ${excluded.map((target) => target.modelStr).join(", ")} (estimatedInputTokens=${estimatedInputTokens}; limits=${excluded.map((target) => `${target.modelStr}:${getModelContextLimitForModelString(target.modelStr) ?? "unknown"}`).join(",")})`
        );
      }
      eligibleTargets = filteredByContext;
    } else {
      log.warn(
        "COMBO",
        `Auto strategy: all candidates filtered by approximate context-window policy (est. ${estimatedInputTokens} tokens), falling back to full pool`
      );
    }
  }
  if (estimatedInputTokens > 0 || normalizeAutoConnectionScope(deps.apiKeyAllowedConnections)) {
    eligibleTargets = await expandAutoComboCandidatePool(
      eligibleTargets,
      combo,
      deps.apiKeyAllowedConnections ?? null
    );
  }

  // Full-catalog expansion can add targets after the initial compatibility pass.
  // Recheck before scoring so unsupported transports cannot consume the retry
  // budget, and retain this pool even when candidate telemetry is unavailable.
  if (hasMediaRequirements(mediaRequirements)) {
    if (
      mediaRequirements.requiresVision &&
      combo.type === "auto" &&
      (combo.nativeVisionOnly === true || isVisionCategoryAutoRoute(combo.id))
    ) {
      eligibleTargets = eligibleTargets.filter((target) =>
        supportsNativeVision(target.providerId || target.provider, target.modelStr)
      );
    }
    eligibleTargets = filterTargetsByRequestCompatibility(eligibleTargets, body, log, combo.name, {
      ...resolveOutputLimitPolicy(config, settings, deps.sourceFormat, "strict"),
    }, mediaRequirements);
    if (eligibleTargets.length === 0) {
      return {
        earlyResponse: errorResponse(
          400,
          "No compatible media transport is available in this Auto pool",
          {
            code: "unsupported_media_input",
            type: "invalid_request_error",
          }
        ),
      };
    }
    orderedTargets = eligibleTargets;
  }

  if (nativeDecision && eligibleTargets.length > 0) {
    // Offer Jev only targets that survive the existing capability and
    // configured context filters. Keep the downstream dispatch recheck.
    const before = eligibleTargets;
    eligibleTargets = filterTargetsByRequestCompatibility(before, body, log, combo.name, {
      failOpen: compatFilterFailOpen,
      ...resolveOutputLimitPolicy(config, settings, deps.sourceFormat),
      preserveStrategyOrder: true,
    }, mediaRequirements);
    if (eligibleTargets.length === 0) {
      const exhaustion = describeCapabilityFilterExhaustion(before, body, combo.name);
      if (exhaustion) {
        return {
          earlyResponse: errorResponseWithComboDiagnostics(400, exhaustion.message, {
            poolSize: before.length,
            attempted: 0,
            excluded: exhaustion.excluded,
            attemptOrder: [],
            terminalReason: exhaustion.terminalReason,
          }, { code: "capability_mismatch", type: "invalid_request_error" }),
        };
      }
      return { earlyResponse: errorResponse(400, "No compatible targets remain for Jev", {
        code: "capability_mismatch", type: "invalid_request_error",
      }) };
    }
    const requirements = config.contextRequirements as ContextRequirements | undefined;
    if (requirements) {
      eligibleTargets = applyContextRequirements(
        eligibleTargets, { ...requirements, preferLargeContext: false }, log
      );
      if (eligibleTargets.length === 0)
        return { earlyResponse: errorResponse(404, "No targets meet the configured context requirements", {
          code: "model_not_found", type: "invalid_request_error",
        }) };
    }
    orderedTargets = eligibleTargets;
  }

  const prompt = extractPromptForIntent(body);
  const systemPrompt = typeof combo?.system_message === "string" ? combo.system_message : undefined;
  const intentConfig = getIntentConfig(settings, combo);
  const intent = classifyWithConfig(prompt, intentConfig, systemPrompt);
  recordComboIntent(combo.name, intent);
  const taskType = mapIntentToTaskType(intent);

  const autoConfig = parseAutoConfig(combo, eligibleTargets);
  const {
    routingStrategy,
    candidatePool,
    weights: configWeights,
    explorationRate,
    modePack: configModePack,
    resetWindowConfig,
    slaPolicy,
    nadirConfig,
    decisionConfig,
    accountPreferences,
  } = autoConfig;

  // Per-request overrides (#6023 / #6024 / #6025 / #3470): X-OmniRoute-Budget,
  // X-OmniRoute-Budget-Fallback and X-OmniRoute-Mode headers (threaded via
  // relayOptions) take precedence over the combo's stored config for this single
  // request. Unknown/garbage header values are ignored so the saved config is
  // preserved.
  const decisionOnly =
    routingStrategy === "decision" ? getDecisionOnlyModels(decisionConfig) : new Set<string>();
  const { budgetCap, budgetFallback, requestBudgetCap, requestBudgetFallback } =
    resolveCandidateBudget(autoConfig, relayOptions);
  const requestModePack = resolveRequestModePack(relayOptions?.mode);
  const modePack = requestModePack.override ? requestModePack.modePack : configModePack;
  // #7008: `weights` must track the *effective* (post-override) modePack, not just
  // the combo's stored one. `selectAutoProvider()` (engine.ts) already re-derives
  // weights internally from the `modePack` it's given, so it correctly reacts to a
  // per-request X-OmniRoute-Mode override — but `scoreAutoTargets()` (the fallback
  // ranking below) has no such re-derivation and only ever sees whatever `weights`
  // it's handed. Without this recompute, a request overriding e.g. `quality-first`
  // to `ship-fast` would select its primary target under ship-fast weights but rank
  // every fallback under the stale quality-first weights — the same
  // select-under-one-policy/rank-under-another bug this module's original fix
  // (parseAutoConfig honoring the combo's own stored modePack) set out to close.
  const weights = requestModePack.override
    ? modePack
      ? (getModePack(modePack) ?? DEFAULT_WEIGHTS)
      : DEFAULT_WEIGHTS
    : configWeights;
  if (
    requestModePack.override ||
    requestBudgetCap !== undefined ||
    requestBudgetFallback !== undefined
  ) {
    log.debug?.(
      "COMBO",
      `Auto strategy: per-request controls applied (mode=${
        requestModePack.override ? (requestModePack.modePack ?? "balanced") : "—"
      }, budgetCap=${requestBudgetCap ?? "—"}, budgetFallback=${requestBudgetFallback ?? "—"})`
    );
  }

  let lastKnownGoodProvider: string | undefined;
  try {
    const { getLKGP } = await import("@/lib/db/settings");
    const lkgp = await getLKGP(combo.name, combo.id || combo.name);
    if (lkgp) lastKnownGoodProvider = lkgp.provider;
  } catch (err) {
    log.warn("COMBO", "Failed to retrieve Last Known Good Provider. This is non-fatal.", { err });
  }

  const autoCandidateResilienceSettings =
    relayOptions?.bypassProviderQuotaPolicy === true
      ? {
          ...resilienceSettings,
          quotaPreflight: {
            ...resilienceSettings.quotaPreflight,
            enabled: false,
          },
        }
      : resilienceSettings;
  // Complexity-aware routing: classify the request's difficulty and feed a
  // tier hint into scoring so tierAffinity / specificityMatch favor
  // candidates whose tier matches the request.  Always-on since #13386 — the
  // former opt-in gate (config.complexityAwareRouting) was orphaned by
  // migration 103 which stripped it as a legacy key, leaving the feature
  // permanently disabled.  The classification is lightweight (regex-only, no
  // LLM call) so always running it has negligible cost.
  const autoManifestHint: RoutingHint | null = await buildComplexityRoutingHint(
    eligibleTargets.filter((t) => t.kind === "model"),
    body,
    log,
    relayOptions?.sessionId
  );

  const {
    sourceCandidates,
    candidates,
    routableCandidates: unfilteredCandidates,
    scoredTargets,
  } = await evaluateAutoCandidates({
    targets: eligibleTargets,
    comboName: combo.name,
    body,
    taskType,
    weights,
    sessionId: relayOptions?.sessionId,
    // Auto scores account load before the final affinity stage checks this setting.
    occupancySessionKey:
      settings?.promptCacheAffinityEnabled === false
        ? undefined
        : relayOptions?.occupancySessionKey,
    resetWindowConfig,
    resilienceSettings: autoCandidateResilienceSettings,
    manifestHint: autoManifestHint,
    buildAutoCandidates,
    apiKeyAllowedConnections: deps.apiKeyAllowedConnections ?? null,
  });
  for (let index = 0; index < sourceCandidates.length; index += 1) {
    sourceCandidates[index].cacheAffinity = candidates[index]?.cacheAffinity;
  }
  const quotaBlockedCount = candidates.length - unfilteredCandidates.length;
  if (quotaBlockedCount > 0) {
    log.info(
      "COMBO",
      `Auto strategy: quota cutoff skipped ${quotaBlockedCount}/${candidates.length} account candidates`
    );
  }
  // Checked before the account-preference filters so an all-quota-blocked pool keeps
  // its 429 whether or not preferences are configured.
  if (candidates.length > 0 && unfilteredCandidates.length === 0) {
    return {
      earlyResponse: unavailableResponse(
        429,
        "All auto strategy candidates are below configured quota cutoffs"
      ),
    };
  }
  const hasAccountPreferences = Object.keys(accountPreferences).length > 0;
  let preferredCandidates = orderAccountPreferences(unfilteredCandidates, accountPreferences);
  if (hasAccountPreferences) {
    const eligibleCandidates = preferredCandidates.filter(
      (candidate) =>
        candidate.circuitBreakerState !== "OPEN" &&
        (!candidatePool.length || candidatePool.includes(candidate.provider))
    );
    // A soft status penalty (#4540) is last-resort, never an exclusion: penalised
    // accounts follow every healthy account, each group kept in tier order.
    preferredCandidates = [
      ...eligibleCandidates.filter((candidate) => !candidate.statusPenalty),
      ...eligibleCandidates.filter((candidate) => candidate.statusPenalty),
    ];
  }
  // Bound both explicit router selection and the attempt order to the same budget pool.
  const { strictBudgetCap, softBudget, restrictToRoutable, routableCandidates } =
    resolveAutoBudgetPool(
      preferredCandidates,
      candidatePool,
      hasAccountPreferences,
      budgetCap,
      budgetFallback,
      estimatedInputTokens
    );
  if (routableCandidates instanceof Response) return { earlyResponse: routableCandidates };
  if (restrictToRoutable && routableCandidates.length === 0) {
    return {
      earlyResponse: unavailableResponse(
        503,
        hasAccountPreferences
          ? "No eligible accounts remain for this combo's account preferences"
          : "No candidates are available for this combo's strict budget check"
      ),
    };
  }
  const penalisedKeys = new Set(
    hasAccountPreferences
      ? routableCandidates
          .filter((candidate) => candidate.statusPenalty)
          .map((candidate) => candidate.executionKey)
      : []
  );
  const healthyCandidates = routableCandidates.filter(
    (candidate) => !penalisedKeys.has(candidate.executionKey)
  );
  const primaryCandidates = healthyCandidates.length > 0 ? healthyCandidates : routableCandidates;
  // Apply the existing Auto pool/recovery policy before Jev sees the menu.
  // The declared fallback tail is unchanged if the preferred pool is exhausted.
  const poolCandidates = nativeDecision
    ? getSoftBudgetCandidates(primaryCandidates, candidatePool)
    : primaryCandidates;
  const selectionCandidates = nativeDecision && autoConfig.candidatePoolMode === "steps"
    ? firstDecisionModelAccountTier(poolCandidates, accountPreferences)
    : firstAccountPreferenceTier(poolCandidates, accountPreferences);
  // Bound classifier work to an ordinary, admitted route; skip all budgeted
  // requests because their cap does not yet account for an auxiliary leg.
  const classifierModel = nativeDecision && decisionConfig?.valid &&
    decisionConfig.config.taskIntelligence?.mode !== "local" &&
    !(typeof budgetCap === "number" && budgetCap > 0) &&
    !config.budgetCalls && !config.budgetWindowMs &&
    !combo.config?.budgetCalls && !combo.config?.budgetWindowMs
      ? decisionConfig.config.taskIntelligence?.model : undefined;
  const classifierKeys = new Set(classifierModel ? selectionCandidates.filter((candidate) =>
    candidate.modelStr === classifierModel && candidate.circuitBreakerState === "CLOSED" &&
    // An unreadable quota snapshot is telemetry failure, not exhaustion (#15347);
    // it must not disable the operator's explicit classifier model.
    (candidate.quotaRemaining > 0 || candidate.quotaUnreadable === true) &&
    !candidate.quotaCutoffBlocked && !candidate.statusPenalty &&
    !candidate.quotaSoftPenalty &&
    !decisionOnly.has(candidate.model)).map((candidate) => candidate.executionKey) : []);
  const classifierTargets = classifierKeys.size ? scoredTargets
    .filter(({ target }) => classifierKeys.has(target.executionKey))
    .map(({ target }) => target) : [];
  // Never add the auxiliary model to Jev's candidates or its recovery tail.
  // Preserve a configured member's existing restrictions; only an independent
  // inventory selection gets its own admission lookup, inside the auxiliary deadline.
  const classifierResolver = classifierModel &&
    !deps.orderedTargets.some((target) => target.modelStr === classifierModel) &&
    !eligibleTargets.some((target) => target.modelStr === classifierModel)
      ? async (signal: AbortSignal): Promise<ResolvedComboTarget | undefined> => {
          const targets = await resolveAnalysisInventoryTargets(
            classifierModel, decisionOnly, deps.apiKeyAllowedConnections ?? null, signal
          );
          if (!targets.length || signal.aborted) return undefined;
          // Do not bypass a member's restrictions via a differently spelled
          // provider/model address. The resolved inventory id is authoritative.
          const resolvedId = parseModel(targets[0].stepId).model;
          if (resolvedId && [...deps.orderedTargets, ...eligibleTargets].some((target) =>
            parseModel(target.modelStr).model === resolvedId)) return undefined;
          const candidates = await buildAutoCandidates(
            targets, combo.name, undefined, resetWindowConfig, resilienceSettings,
            deps.apiKeyAllowedConnections ?? null
          );
          if (signal.aborted) return undefined;
          const healthy = candidates.filter((candidate) =>
            candidate.circuitBreakerState === "CLOSED" &&
            (candidate.quotaRemaining > 0 || candidate.quotaUnreadable === true) &&
            !candidate.quotaCutoffBlocked && !candidate.statusPenalty &&
            !candidate.quotaSoftPenalty && !decisionOnly.has(candidate.model));
          return scoreAutoTargets(targets, healthy, "general", weights)[0]?.target;
        }
      : undefined;
  const heldCandidate = await findHeldCandidate(deps, eligibleTargets, selectionCandidates);
  // G2: Register candidates so chatCore can mark quotaSoftPenalty via setCandidateQuotaSoftPenalty.
  // The token names this execution's bucket: only this request can release it.
  const candidateToken = deps.candidateToken ?? nextExecutionCandidateToken();
  _registerExecutionCandidates(routableCandidates, candidateToken);
  if (routableCandidates.length > 0) {
    let selectedProvider: string | null = null;
    let selectedModel: string | null = null;
    let selectedConnectionId: string | null = null;
    let selectionReason = "";
    let strategyRanking: StrategyRankingEntry[] | undefined;
    let recordTaskRecovery: RoutingDecision["recordTaskRecovery"];
    let acceptedDecisionModel: string | undefined;
    let observedTaskPhase: RoutingDecision["observedTaskPhase"];
    const allowsTarget = (target: ResolvedComboTarget) =>
      isDecisionModelAllowed(
        parseModel(target.modelStr).model || target.modelStr,
        decisionOnly,
        acceptedDecisionModel
      );

    if (routingStrategy !== "rules") {
      if (routingStrategy === "decision") {
        const models = [...new Set(selectionCandidates.map((candidate) => candidate.model))];
        log.debug?.("COMBO", `Decision candidate models (${models.length}): ${models.join(", ")}`);
        if (nativeDecision) {
          const stages = [
            ["resolved", deps.orderedTargets.map((target) => target.modelStr)],
            ["compatible", eligibleTargets.map((target) => target.modelStr)],
            ["accounts", candidates.map((candidate) => candidate.modelStr)],
            ["quota", unfilteredCandidates.map((candidate) => candidate.modelStr)],
            ["budget_and_preferences", routableCandidates.map((candidate) => candidate.modelStr)],
            ["status_penalty", primaryCandidates.map((candidate) => candidate.modelStr)],
            ["provider_pool_or_health", poolCandidates.map((candidate) => candidate.modelStr)],
            ["account_preference_tier", selectionCandidates.map((candidate) => candidate.modelStr)],
          ] as const;
          let previous = new Set(stages[0][1]);
          const losses = [];
          for (const [stage, ids] of stages.slice(1)) {
            const current = new Set(ids);
            const removed = [...previous].filter((id) => !current.has(id));
            if (removed.length) losses.push({ stage, count: removed.length, models: removed.slice(0, 20) });
            previous = current;
          }
          if (losses.length) {
            const poolKeys = new Set(poolCandidates.map((candidate) => candidate.modelStr));
            const providerPoolExcluded = [...new Set(primaryCandidates
              .filter((candidate) => candidatePool.length > 0 &&
                !candidatePool.includes(candidate.provider) && !poolKeys.has(candidate.modelStr))
              .map((candidate) => candidate.modelStr))];
            log.info("COMBO", `Decision admission losses: ${JSON.stringify(losses)}; providerPoolExcluded=${JSON.stringify(providerPoolExcluded.slice(0, 20))}; providerPoolExcludedCount=${providerPoolExcluded.length}`);
          }
        }
      }
      try {
        const decision = await selectWithStrategyAsync(
          selectionCandidates,
          {
            taskType,
            requestHasTools,
            ...(nativeDecision ? { requestHasVision: mediaRequirements.requiresVision } : {}),
            lastKnownGoodProvider,
            // #11181: the Routing tab persists an LKGP on/off toggle and
            // LKGPStrategy guards on `context.lkgpEnabled === false`, but the
            // field was never forwarded into this context, so the guard never
            // saw the setting and the off-switch was unreachable.
            lkgpEnabled: (settings as { lkgpEnabled?: unknown } | null | undefined)?.lkgpEnabled as
              boolean | undefined,
            estimatedInputTokens,
            ...(nativeDecision && {
              nativeContext: {
                comboContextLength: combo.context_length,
                requestedOutputTokens: mediaRequirements.requestedOutputTokens,
              },
            }),
            sla: slaPolicy,
            weights,
            explorationRate,
            heldCandidate,
            manifestHint: autoManifestHint,
            messages: body.messages,
            nadir: nadirConfig,
            decision: buildDecisionRoutingContext(
              decisionConfig,
              {
                ...deps.decisionRuntime,
                comboName: combo.name,
                classifierTargets,
                classifierResolver,
                analysisScope: {
                  apiKeyId: relayOptions?.apiKeyId ?? null,
                  comboId: combo.id || combo.name,
                },
                taskScope:
                  relayOptions?.apiKeyId && relayOptions.conversationId
                    ? {
                        apiKeyId: relayOptions.apiKeyId,
                        conversationId: relayOptions.conversationId,
                        comboId: combo.id || combo.name,
                      }
                    : undefined,
              },
              body,
              deps.apiKeyAllowedConnections
            ),
          },
          routingStrategy
        );
        selectedProvider = decision.provider;
        selectedModel = decision.model;
        selectedConnectionId = decision.connectionId ?? null;
        selectionReason = decision.reason;
        strategyRanking = decision.ranking;
        recordTaskRecovery = decision.recordTaskRecovery;
        acceptedDecisionModel = decision.acceptedDecisionModel;
        observedTaskPhase = decision.observedTaskPhase;
        autoUsedExplicitRouter = true;
        decisionOwnsOrder = decision.preserveDecisionOrder === true;
        semanticRanking = routingStrategy === "decision" && !!decision.ranking?.length;
      } catch (err) {
        log.warn(
          "COMBO",
          `Auto strategy '${routingStrategy}' failed (${err?.message || "unknown"}), falling back to rules`
        );
      }
    }

    if (!selectedProvider || !selectedModel) {
      const ordinaryCandidates = ordinaryDecisionCandidates(selectionCandidates, decisionOnly);
      if (decisionOnly.size && ordinaryCandidates.length === 0) {
        _unregisterExecutionCandidates([candidateToken]);
        return {
          earlyResponse: unavailableResponse(
            503,
            "No ordinary candidates remain; decision-only models require an accepted decision"
          ),
        };
      }
      let selection;
      try {
        selection = selectAutoProvider(
          {
            id: combo.id || combo.name,
            name: combo.name,
            type: "auto",
            candidatePool,
            weights,
            modePack,
            budgetCap,
            budgetFallback,
            estimatedInputTokens,
            explorationRate,
            heldCandidate,
            manifestHint: autoManifestHint,
          },
          ordinaryCandidates,
          taskType
        );
      } catch (err) {
        // #3470: `budgetFallback: "strict"` refuses to select when every candidate
        // exceeds `budgetCap` — surface a clear cost-exceeds-budget response
        // instead of letting it propagate as an unhandled 500.
        if (err instanceof BudgetExceededError) {
          _unregisterExecutionCandidates([candidateToken]);
          return { earlyResponse: errorResponse(402, err.message) };
        }
        _unregisterExecutionCandidates([candidateToken]);
        throw err;
      }
      selectedProvider = selection.provider;
      selectedModel = selection.model;
      selectedConnectionId = selection.connectionId ?? null;
      selectionReason = `score=${selection.score.toFixed(3)}${selection.isExploration ? " (exploration)" : ""}`;
    }

    const routableKeys = new Set(routableCandidates.map((candidate) => candidate.executionKey));
    let rankedTargets = orderAccountPreferences(
      scoredTargets
        .filter((entry) => !restrictToRoutable || routableKeys.has(entry.target.executionKey))
        .map((entry) => entry.target)
        .filter(allowsTarget),
      accountPreferences
    );
    let chosenTarget = rankedTargets.find((target) => {
      const parsed = parseModel(target.modelStr);
      const modelId = parsed.model || target.modelStr;
      return (
        target.provider === selectedProvider &&
        modelId === selectedModel &&
        (!selectedConnectionId || target.connectionId === selectedConnectionId)
      );
    });
    const semanticModel = acceptedDecisionModel;
    // Native Jev owns the model, not a specific account. A stale account may
    // be replaced only by another eligible account for the accepted model.
    if (
      routingStrategy === "decision" &&
      decisionConfig?.valid &&
      decisionConfig.config.decider === "systemone" &&
      acceptedDecisionModel
    ) {
      const primaryKeys = new Set(selectionCandidates.map((candidate) => candidate.executionKey));
      nativeModelOrder = [...new Set([acceptedDecisionModel, ...(strategyRanking ?? []).map((entry) => entry.model)])];
      const matches = (target: ResolvedComboTarget) =>
        primaryKeys.has(target.executionKey) &&
        (parseModel(target.modelStr).model || target.modelStr) === acceptedDecisionModel;
      chosenTarget =
        chosenTarget && matches(chosenTarget) ? chosenTarget : rankedTargets.find(matches);
      if (chosenTarget) {
        authoritativeDecisionModel = acceptedDecisionModel;
      } else {
        log.warn("COMBO", "Accepted Jev model no longer eligible; checking surviving semantic alternatives");
        recordDecisionMetric(combo.name, {
          kind: "fallback",
          reason: "accepted_model_unavailable",
        });
        acceptedDecisionModel = undefined;
        recordTaskRecovery = undefined;
        const recovery = restoreNativeRecoveryOrder(
          rankedTargets.filter(allowsTarget),
          primaryKeys,
          nativeModelOrder,
          (target) => parseModel(target.modelStr).model || target.modelStr
        );
        rankedTargets = recovery.targets;
        decisionOwnsOrder = recovery.rankedHead;
        semanticRanking = recovery.rankedHead;
        if (recovery.rankedHead) {
          chosenTarget = rankedTargets[0];
          selectionReason = "decision(systemone): semantic recovery (accepted_model_unavailable)";
        } else {
          nativeModelOrder = undefined;
          selectionReason = "decision(systemone): fallback (accepted_model_unavailable)";
        }
      }
    }
    const selectedTarget =
      chosenTarget ??
      rankedTargets[0] ??
      (!(softBudget || strictBudgetCap) ? eligibleTargets.find(allowsTarget) : undefined);
    if (!selectedTarget) {
      _unregisterExecutionCandidates([candidateToken]);
      return {
        earlyResponse: unavailableResponse(
          429,
          "No auto strategy targets remained after quota cutoff filtering"
        ),
      };
    }

    // Keep eligibleTargets as the last-resort fallback tail: dedupe drops the
    // routable ranked ones (and, when the cutoff is OFF, makes this identical to
    // the pre-cutoff behavior), but a quota-blocked target still survives as a
    // final fallback instead of vanishing — the hard cutoff only de-prioritizes.
    // Only learn from a real different-model recovery following repeated
    // pre-content empty responses of the semantic primary. Do not learn from
    // auth, quota, malformed input, or skipped/hedged targets.
    const observePhase =
      routingStrategy === "decision" &&
      decisionConfig?.valid === true &&
      (decisionConfig.config.decider === "systemone" || decisionConfig.config.phaseAware === true);
    if (routingStrategy === "decision" && (semanticModel || observePhase)) {
      // Reuse the native request's classification; do not reclassify an
      // accepted decision for telemetry. Legacy metrics retain their behavior.
      const executedPhase = observePhase
        ? nativeDecision
          ? (observedTaskPhase ?? "unknown")
          : analyzeTaskPhase(body).phase
        : undefined;
      decisionExecutionFeedback = (winner) => {
        const model = parseModel(winner.modelStr).model || winner.modelStr;
        if (semanticModel)
          recordDecisionMetric(combo.name, {
            kind: model === semanticModel ? "matchedExecutions" : "changedExecutions",
          });
        if (executedPhase)
          recordDecisionMetric(combo.name, { kind: "executedPhase", phase: executedPhase, model });
      };
    }
    const feedback = recordTaskRecovery;
    if (feedback) {
      taskRecoveryFeedback = (winner, failures) => {
        if (winner.modelStr === selectedTarget.modelStr) return;
        const primaryFailures = failures.filter(
          (failure) =>
            failure.model === selectedTarget.modelStr &&
            /empty response \(no content block\)|empty (?:claude )?stream/i.test(failure.error) &&
            (failure.kind === "quality" ||
              failure.kind === "provider" ||
              failure.kind === "upstream")
        ).length;
        const parsed = parseModel(winner.modelStr);
        if (
          feedback(
            { provider: winner.provider, model: parsed.model || winner.modelStr },
            primaryFailures
          )
        ) {
          log.info("COMBO", `Task recovery affinity recorded: ${winner.modelStr} (120s max)`);
        }
      };
    }
    const preserveRungOrder =
      !nativeModelOrder &&
      (combo as { autoConfig?: { preserveRungOrder?: unknown } })?.autoConfig?.preserveRungOrder ===
        true;
    // The selector's pool already excludes the quota tail and lower preference
    // tiers. Subscription ladder variants keep the incoming rung order.
    if (!preserveRungOrder) {
      primaryTierKeys = new Set(
        selectionCandidates
          .filter((candidate) =>
            isDecisionModelAllowed(candidate.model, decisionOnly, acceptedDecisionModel)
          )
          .map((candidate) => candidate.executionKey)
      );
    }
    const headTargets = preserveRungOrder
      ? restoreIncomingOrder(rankedTargets, eligibleTargets)
      : [selectedTarget, ...orderByStrategyRanking(rankedTargets, strategyRanking)];
    const fallbackTargets = getAutoFallbackTargets(
      eligibleTargets,
      candidates,
      hasAccountPreferences,
      softBudget,
      strictBudgetCap,
      estimatedInputTokens
    );
    orderedTargets = dedupeTargetsByExecutionKey(
      [...headTargets, ...fallbackTargets.filter(allowsTarget)].filter(
        (entry): entry is ResolvedComboTarget => entry !== undefined && entry !== null
      )
    );
    orderedTargets = orderAccountPreferences(
      orderedTargets,
      accountPreferences,
      !!nativeModelOrder
    );
    if (penalisedKeys.size > 0) {
      const head = nativeModelOrder ? orderedTargets.slice(0, 1) : [];
      const rest = nativeModelOrder ? orderedTargets.slice(1) : orderedTargets;
      orderedTargets = [
        ...head,
        ...rest.filter((target) => !penalisedKeys.has(target.executionKey)),
        ...rest.filter((target) => penalisedKeys.has(target.executionKey)),
      ];
    }
    if (hasAccountPreferences) {
      log.info(
        "COMBO",
        `Account preferences: ${orderedTargets.length} concrete targets ordered preferred → normal → reserve; excluded accounts removed`
      );
    }

    log.info(
      "COMBO",
      `Auto selection: ${selectedTarget?.modelStr || `${selectedProvider}/${selectedModel}`} | intent=${intent} task=${taskType} | strategy=${routingStrategy} | ${selectionReason}`
    );
  } else {
    if (decisionOnly.size) {
      _unregisterExecutionCandidates([candidateToken]);
      return {
        earlyResponse: unavailableResponse(
          503,
          "No eligible candidates remain for the decision-only model policy"
        ),
      };
    }
    log.warn("COMBO", "Auto strategy has no candidates, keeping default ordering");
  }

  return {
    orderedTargets,
    autoUsedExplicitRouter,
    decisionOwnsOrder,
    authoritativeDecisionModel,
    nativeModelOrder,
    semanticRanking,
    primaryTierKeys,
    taskRecoveryFeedback,
    decisionExecutionFeedback,
    familyRecoveryBudget: createComboFamilyBudget(
      strictBudgetCap || (softBudget ? budgetCap : undefined),
      estimatedInputTokens,
      routableCandidates
    ),
    candidateToken,
  };
}
