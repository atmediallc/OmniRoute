/**
 * `decision` auto-router strategy: a decider picks the model, `rules` picks the connection.
 *
 * The combo's decision block (`config.auto.decision`, decision/schema.ts) names the decider:
 *   - `systemone`   — TypeSafe System One (base client, #15278);
 *   - `http`        — an operator URL on the System One or OpenAI-chat wire (#18555, #15641);
 *   - `combo-model` — one of the operator's own models, in process (fusion-judge style).
 *
 * The answer narrows the pool to the chosen model and the fallback (`rules`) picks the
 * connection. Every failure — flag off, missing or invalid config, missing credential,
 * timeout, HTTP error, bad answer, out-of-menu choice, low confidence, recursion — returns
 * the `rules` decision with `decision(<kind>): fallback (<reason>)` in the reason. The log
 * line never carries a URL, key, prompt or upstream body.
 *
 * COMBO_DECISION_ROUTER_ENABLED (default off) gates every decider: while it is off no
 * decider is built, so no credential is read and nothing is fetched.
 */
import { randomBytes } from "node:crypto";
import { DecisionSingleFlight } from "../decision/singleFlight.ts";
import { clampDecisionTimeout } from "../decision/config.ts";
import { recordDecisionMetric } from "../decision/metrics.ts";
import { isRegisteredFeatureFlagEnabled } from "../../utils/registeredFeatureFlag.ts";
import { lruMap } from "../../utils/lruMap.ts";
import { opaqueTokenFingerprint } from "../../utils/opaqueTokenFingerprint.ts";
import { createDeciderForConfig, type DecisionRoutingContext } from "../decision/factory.ts";
import {
  buildDecisionMenu,
  describeDecisionMenu,
  extractDecisionUserTurn,
  extractImageOnlyDecisionTurn,
  type DecisionUserTurn,
} from "../decision/menu.ts";
import type { DecisionRoutingConfig } from "../decision/schema.ts";
import {
  decisionRejectionReason,
  validatedDecisionProbabilities,
  buildSemanticRanking,
  phaseDecisionInstructions,
  effectiveDecisionConfig,
} from "../decision/policy.ts";
import { analyzeTaskPhase, type TaskPhaseSignal } from "../decision/taskPhase.ts";
import { formatTaskActivityDiagnostics } from "../decision/taskActivity.ts";
import {
  collectNativeContextLimits,
  contextFit,
  withNativeContextEvidence,
  type ContextLimitLookup,
  type ContextLimits,
} from "../decision/nativeContextEvidence.ts";
import { buildNativeSemanticRanking, nativeChoiceDiagnostics } from "../decision/choiceMath.ts";
import { selectNativeChoiceAccount } from "../decision/nativeAccountSelection.ts";
import { decisionDepth } from "../decision/scope.ts";
import { enrichTaskIntelligence, type TaskIntelligenceResult } from "../decision/taskIntelligence.ts";
import { TaskIntelligenceGuard } from "../decision/taskIntelligenceGuard.ts";
import { getDecisionOnlyModels, ordinaryDecisionCandidates } from "../decision/modelPolicy.ts";
import { decisionFailure, type Decider, type DecisionChoiceSuccess } from "../decision/types.ts";
import type { ProviderCandidate } from "./scoring.ts";
import { normalizeScoringWeights } from "./scoring.ts";
import type { RouterStrategy, RoutingContext, RoutingDecision } from "./routerStrategy.ts";

export const DECISION_ROUTER_FLAG = "COMBO_DECISION_ROUTER_ENABLED";

const TASK_DECISION_TTL_MS = 15 * 60 * 1000;
const MAX_TASK_DECISIONS = 1024;
const TASK_RECOVERY_TTL_MS = 120_000;
const TASK_RECOVERY_FAILURE_THRESHOLD = 2;
type ChosenModel = Pick<DecisionChoiceSuccess, "choice" | "confidence" | "backendModel"> & {
  probabilities?: Record<string, number>;
};
type CachedTaskDecision = {
  chosen: ChosenModel;
  expiresAt: number;
  recovery?: { provider: string; model: string; expiresAt: number };
};

export interface DecisionStrategyOptions {
  fallback: RouterStrategy;
  /** Flag seam (tests). */
  isEnabled?: () => boolean;
  /** Decider seam (tests). */
  createDecider?: (config: DecisionRoutingConfig, context: DecisionRoutingContext) => Decider;
  /** Optional catalog-resolution seam for deterministic tests. */
  contextLimitLookup?: ContextLimitLookup;
}

type Prepared =
  | { skip: string; kind?: string }
  | {
      config: DecisionRoutingConfig;
      decision: DecisionRoutingContext;
      options: Record<string, string>;
      turn: DecisionUserTurn;
      menuSize: number;
      phase?: TaskPhaseSignal;
      weights: ReturnType<typeof normalizeScoringWeights>;
    };

/** Score rounded to four decimals for the log. */
function formatScore(value: number): string {
  return Number.isFinite(value) ? String(Number(value.toFixed(4))) : "invalid";
}

export class DecisionStrategyImpl implements RouterStrategy {
  readonly name = "decision";
  readonly description =
    "Asks the configured decider (TypeSafe, an operator URL or one of the combo's own models) which model in the pool fits the request; connection choice and every failure fall back to the rules strategy";

  private readonly fallback: RouterStrategy;
  private readonly isEnabled: () => boolean;
  private readonly createDecider: NonNullable<DecisionStrategyOptions["createDecider"]>;
  private readonly contextLimitLookup?: ContextLimitLookup;
  private readonly taskDecisions = lruMap<CachedTaskDecision>(MAX_TASK_DECISIONS);
  private readonly taskKeySecret = randomBytes(32);
  private readonly flights = new DecisionSingleFlight();
  private readonly analysisGuard = new TaskIntelligenceGuard();
  private readonly taskGenerations = lruMap<symbol>(MAX_TASK_DECISIONS);
  private readonly resultChoices = new WeakMap<DecisionChoiceSuccess, ChosenModel>();

  constructor(options: DecisionStrategyOptions) {
    this.fallback = options.fallback;
    this.isEnabled =
      options.isEnabled ?? (() => isRegisteredFeatureFlagEnabled(DECISION_ROUTER_FLAG));
    this.createDecider = options.createDecider ?? createDeciderForConfig;
    this.contextLimitLookup = options.contextLimitLookup;
  }

  select(pool: ProviderCandidate[], context: RoutingContext): RoutingDecision {
    return this.fallbackDecision(pool, context, "sync_caller");
  }

  async selectAsync(pool: ProviderCandidate[], context: RoutingContext): Promise<RoutingDecision> {
    const healthy = pool.filter((item) => item.circuitBreakerState !== "OPEN");
    const candidates = healthy.length ? healthy : pool;
    if (!candidates.length) throw new Error(`[${this.name}] No candidates available`);
    const prepared = this.prepare(candidates, context);
    if ("skip" in prepared) {
      return this.fallbackDecision(candidates, context, prepared.skip, prepared.kind);
    }
    const { config, decision, options, turn, menuSize, phase, weights } = prepared;
    const kind = config.decider;
    const metricName = decision.comboName;
    if (phase) {
      recordDecisionMetric(metricName, { kind: "phase", phase: phase.phase, activity: phase.activity });
    }
    const decisionOnly = getDecisionOnlyModels(decision.config);
    const ttlMs =
      config.taskCacheMinutes === undefined
        ? TASK_DECISION_TTL_MS
        : config.taskCacheMinutes * 60_000;
    const taskKey = ttlMs > 0 ? this.taskDecisionKey(prepared, candidates) : null;
    const cached =
      taskKey && turn.continuation && !decision.signal?.aborted
        ? this.taskDecisions.get(taskKey)
        : undefined;
    const reused = !!cached && cached.expiresAt > Date.now();
    let chosen: ChosenModel;
    let joined = false;
    let nativeContextLimits: ReadonlyMap<string, ContextLimits> | undefined;
    let intelligence: TaskIntelligenceResult | undefined;
    if (reused && cached) {
      chosen = cached.chosen;
      recordDecisionMetric(metricName, { kind: "reused" });
    } else {
      // The bounded auxiliary stage precedes the independent Jev flight; it
      // cannot consume Jev's deadline or return a model selection.
      if (kind === "systemone") {
        if (decision.config?.valid && decision.config.taskIntelligenceInvalid) {
          intelligence = { status: "invalid_config", latencyMs: 0 };
        } else if (config.taskIntelligence) {
          intelligence = await enrichTaskIntelligence(config.taskIntelligence, decision, turn, phase, this.analysisGuard);
        }
        if (intelligence) {
          recordDecisionMetric(metricName, {
            kind: "taskIntelligence",
            status: intelligence.status,
            latencyMs: intelligence.latencyMs,
            resolvedPhase: intelligence.resolvedPhase,
          });
        }
      }
      const baseInstructions = phaseDecisionInstructions(
        config,
        context,
        phase?.phase,
        options,
        weights,
        turn.continuation,
        phase?.lastKnownPhase,
        phase?.activity
      );
      const instructions = [baseInstructions, intelligence?.hint].filter(Boolean).join(" ") || undefined;
      const execute = async (signal: AbortSignal | null | undefined) => {
        if (signal?.aborted) return decisionFailure("refused");
        // The producer owns the generation and cache write, not each waiter.
        // This prevents older results or cancelled callers from overwriting
        // a later classification of the same task.
        const generation = Symbol();
        if (taskKey && !signal?.aborted) {
          this.taskGenerations.set(taskKey, generation);
          const previous = this.taskDecisions.get(taskKey);
          if (previous) this.taskDecisions.set(taskKey, { ...previous, expiresAt: 0 });
        }
        // Context evidence is optional, bounded and computed inside the existing
        // native decision flight. It never changes the menu or acceptance policy.
        let requestOptions = options;
        if (kind === "systemone" && context.nativeContext) {
          const limits = await collectNativeContextLimits(
            Object.keys(options),
            candidates,
            context.nativeContext,
            {
              signal,
              lookup: this.contextLimitLookup,
              timeoutMs: Math.floor(clampDecisionTimeout(config.timeoutMs) / 10),
            }
          );
          if (signal?.aborted) return decisionFailure("refused");
          nativeContextLimits = limits;
          requestOptions = withNativeContextEvidence(
            options,
            limits,
            context.estimatedInputTokens,
            context.nativeContext.requestedOutputTokens
          );
        }
        if (signal?.aborted) return decisionFailure("refused");
        const result = await this.createDecider(
          config,
          decision
        )({
          state: turn.state,
          options: requestOptions,
          instructions,
          signal,
        });
        if (result.ok && result.usage)
          recordDecisionMetric(metricName, { kind: "usage", ...result.usage });
        if (result.ok && !decisionRejectionReason(result, options, config.minConfidence, config)) {
          // Give each actual producer a distinct result identity, even if a
          // test or an injected decider returns a shared object.
          const answer = { ...result };
          const choice = this.toChosen(answer, config, options);
          this.resultChoices.set(answer, choice);
          if (taskKey && !signal?.aborted && this.taskGenerations.get(taskKey) === generation) {
            this.taskDecisions.set(taskKey, { chosen: choice, expiresAt: Date.now() + ttlMs });
          }
          return answer;
        }
        return result;
      };
      // Never share a request-bound in-process dispatcher. Include the
      // actual transmitted hints in the flight key, not the long-lived cache.
      // Native Jev uses an independent flight: bound the whole operation
      // (including credential lookup), without caching or joining requests.
      const flightKey =
        kind === "systemone"
          ? Symbol()
          : taskKey && config.decider !== "combo-model"
            ? opaqueTokenFingerprint(JSON.stringify([taskKey, instructions]), {
                key: this.taskKeySecret,
              })
            : null;
      const started = Date.now();
      const flight = flightKey
        ? await this.flights.run(
            flightKey,
            decision.signal,
            clampDecisionTimeout(config.timeoutMs),
            execute
          )
        : { result: await execute(decision.signal), joined: false };
      joined = flight.joined;
      const result = flight.result;
      recordDecisionMetric(
        metricName,
        joined ? { kind: "coalesced" } : { kind: "fresh", latencyMs: Date.now() - started }
      );
      if (decision.signal?.aborted) {
        return this.fallbackDecision(candidates, context, "refused", kind, undefined, phase);
      }
      const rejected = decisionRejectionReason(result, options, config.minConfidence, config);
      if (rejected) {
        const answer = result.ok ? (result as DecisionChoiceSuccess) : undefined;
        const detail = answer
          ? `choice=${Object.hasOwn(options, answer.choice) ? JSON.stringify(answer.choice) : "outside_menu"}; confidence=${formatScore(answer.confidence)}; minimum=${config.minConfidence ?? "none"}; probabilities=${JSON.stringify(validatedDecisionProbabilities(answer, options) ?? {})}`
          : !result.ok && Number.isInteger(result.status) && result.status! >= 100 && result.status! <= 599
            ? `httpStatus=${result.status}`
            : undefined;
        if (result.ok && rejected === "low_confidence") {
          recordDecisionMetric(metricName, {
            kind: "rejectedChoice",
            model: (result as DecisionChoiceSuccess).choice,
          });
        }
        return this.fallbackDecision(candidates, context, rejected, kind, detail, phase);
      }
      const answer = result as DecisionChoiceSuccess;
      chosen = this.resultChoices.get(answer) ?? this.toChosen(answer, config, options);
    }

    const entry = taskKey ? this.taskDecisions.get(taskKey) : undefined;
    const recovery = reused ? cached?.recovery : undefined;
    const recoveryCandidates =
      recovery && recovery.expiresAt > Date.now()
        ? candidates.filter(
            (item) =>
              !decisionOnly.has(item.model) &&
              item.model === recovery.model &&
              item.provider === recovery.provider &&
              item.circuitBreakerState !== "OPEN"
          )
        : [];
    const recovering = recoveryCandidates.length > 0;
    const matching = recovering
      ? recoveryCandidates
      : candidates.filter((item) => item.model === chosen.choice);
    if (!matching.length)
      return this.fallbackDecision(candidates, context, "out_of_menu", kind, undefined, phase);
    const picked = kind === "systemone"
      ? selectNativeChoiceAccount(matching, context, this.fallback)
      : this.fallback.select(matching, context);
    recordDecisionMetric(metricName, {
      kind: "accepted",
      model: chosen.choice,
      confidence: chosen.confidence,
    });
    if (recovering) recordDecisionMetric(metricName, { kind: "recovery" });
    // The request-local callback is invoked only by the actual winning combo attempt,
    // not by speculative losers, a preview or a decider response. Keep the semantic
    // choice unchanged and bound recovery to this exact authenticated task/menu.
    const recordTaskRecovery: RoutingDecision["recordTaskRecovery"] =
      taskKey && entry && entry.chosen === chosen && !recovering
        ? (winner, failures) => {
            if (
              failures < TASK_RECOVERY_FAILURE_THRESHOLD ||
              decision.signal?.aborted ||
              this.taskDecisions.get(taskKey) !== entry ||
              entry.expiresAt <= Date.now() ||
              (winner.provider === picked.provider && winner.model === picked.model) ||
              winner.model === chosen.choice ||
              decisionOnly.has(winner.model) ||
              !candidates.some(
                (item) =>
                  item.provider === winner.provider &&
                  item.model === winner.model &&
                  item.circuitBreakerState !== "OPEN"
              )
            )
              return false;
            this.taskDecisions.set(taskKey, {
              ...entry,
              recovery: {
                provider: winner.provider,
                model: winner.model,
                expiresAt: Math.min(entry.expiresAt, Date.now() + TASK_RECOVERY_TTL_MS),
              },
            });
            return true;
          }
        : undefined;
    // Keep the projection local and log only coverage and an advisory enum.
    // Unknown metadata must remain visibly unknown, never a fit guarantee.
    const contextDiagnostics = nativeContextLimits
      ? `; contextEvidence=${nativeContextLimits.size}/${menuSize}; selectedContextFit=${contextFit(
          nativeContextLimits.get(chosen.choice),
          context.estimatedInputTokens,
          context.nativeContext?.requestedOutputTokens
        )}`
      : "";
    const nativeDiagnostics = kind === "systemone" && chosen.probabilities
      ? nativeChoiceDiagnostics(chosen.choice, chosen.probabilities)
      : undefined;
    const mathDiagnostics = nativeDiagnostics
      ? `; choiceMargin=${formatScore(nativeDiagnostics.margin)}; choiceEntropy=${formatScore(nativeDiagnostics.entropy)}`
      : "";
    const intelligenceDiagnostics = intelligence ? `; taskIntelligence=${intelligence.status}; taskIntelligencePhase=${intelligence.resolvedPhase ?? "unknown"}; taskIntelligenceMs=${intelligence.latencyMs}${intelligence.abstentionReason ? `; taskIntelligenceAbstention=${intelligence.abstentionReason}` : ""}${intelligence.deferredReason ? `; taskIntelligenceDeferred=${intelligence.deferredReason}` : ""}${intelligence.timeoutStage ? `; taskIntelligenceTimeoutStage=${intelligence.timeoutStage}` : ""}` : "";
    const menuOmissions = [...new Set(candidates.map((candidate) => candidate.model))].filter((model) => !Object.hasOwn(options, model));
    const menuDiagnostics = menuOmissions.length ? `; menuLimitExcluded=${JSON.stringify(menuOmissions.slice(0, 20))}; menuLimitExcludedCount=${menuOmissions.length}` : "";
    const activityDiagnostics = phase?.activity
      ? "; " + formatTaskActivityDiagnostics(phase.activity)
      : "";
    const model = chosen.backendModel
      ? `; decision model ${JSON.stringify(chosen.backendModel)}`
      : "";
    return {
      ...picked,
      strategy: this.name,
      preserveDecisionOrder:
        config.decider === "systemone" ||
        config.preserveDecisionOrder === true ||
        decisionOnly.size > 0,
      acceptedDecisionModel: recovering ? undefined : chosen.choice,
      ...(kind === "systemone" && phase && { observedTaskPhase: phase.phase }),
      ranking:
        config.semanticFailover && chosen.probabilities
          ? kind === "systemone"
            ? buildNativeSemanticRanking(candidates, chosen.probabilities, chosen.choice)
            : buildSemanticRanking(candidates, chosen.probabilities)
          : undefined,
      recordTaskRecovery,
      candidatesConsidered: candidates.length,
      reason: `decision(${kind}): selected ${chosen.choice} from ${menuSize}; confidence ${formatScore(
        chosen.confidence
      )}${model}${reused ? "; task decision reused" : joined ? "; task decision coalesced" : ""}${recovering ? `; task recovery affinity ${picked.provider}/${picked.model}` : ""}${phase ? `; phase=${phase.phase}${phase.lastKnownPhase ? `; previousActivity=${phase.lastKnownPhase}` : ""}${activityDiagnostics}; probabilities=${JSON.stringify(chosen.probabilities ?? {})}` : ""}${contextDiagnostics}${mathDiagnostics}${intelligenceDiagnostics}${menuDiagnostics} (${picked.reason})`,
    };
  }

  private toChosen(
    answer: DecisionChoiceSuccess,
    config: DecisionRoutingConfig,
    options: Record<string, string>
  ): ChosenModel {
    return {
      choice: answer.choice,
      confidence: answer.confidence,
      backendModel: answer.backendModel,
      probabilities:
        config.semanticFailover || config.phaseAware
          ? validatedDecisionProbabilities(answer, options)
          : undefined,
    };
  }

  /** Every check that happens before a decider is built; the flag comes first. */
  private prepare(candidates: ProviderCandidate[], context: RoutingContext): Prepared {
    // Off means no credential read and no fetch: nothing below runs.
    if (!this.isEnabled()) return { skip: "disabled" };
    if (decisionDepth() > 0) return { skip: "recursion" };
    const decision = context.decision;
    const resolved = decision?.config;
    if (!decision || !resolved?.valid) return { skip: "not_configured" };
    const config = effectiveDecisionConfig(resolved.config);
    const body = decision.body ?? { messages: context.messages };
    const turn = extractDecisionUserTurn(body, (text) =>
      opaqueTokenFingerprint(text, { key: this.taskKeySecret })
    ) ?? (config.decider === "systemone" ? extractImageOnlyDecisionTurn(body) : null);
    if (!turn) return { skip: "no_user_text", kind: config.decider };
    const phase = config.phaseAware
      ? analyzeTaskPhase(body, turn, config.decider === "systemone")
      : undefined;
    const menu = buildDecisionMenu(candidates, config.maxCandidates, config);
    // A sole ordinary target needs no decision. A protected target still
    // requires explicit authorization; never turn it into an ordinary fallback.
    const requiresAuthorization =
      config.decider === "systemone" &&
      menu.length === 1 &&
      getDecisionOnlyModels(resolved).has(menu[0]);
    if (menu.length < 2 && !requiresAuthorization) {
      return { skip: "single_option", kind: config.decider };
    }
    const options = describeDecisionMenu(
      menu,
      candidates,
      config.descriptions,
      config.includeModelCosts,
      config.decider === "systemone"
    );
    return {
      config,
      decision,
      options,
      turn,
      menuSize: menu.length,
      phase,
      weights: normalizeScoringWeights(context.weights),
    };
  }

  /**
   * Cache a model choice, never a connection, prompt or tool transcript.
   * Only authenticated, tracked conversations may reuse a choice. Configuration,
   * menu or eligible-target changes force a fresh decision; a new human turn
   * always asks even if the text is identical. The digest is process-local.
   */
  private taskDecisionKey(
    prepared: Exclude<Prepared, { skip: string }>,
    candidates: ProviderCandidate[]
  ): string | null {
    const { config, decision, options, turn } = prepared;
    const scope = decision.taskScope;
    if (!scope?.apiKeyId || !scope.conversationId || !scope.comboId) return null;
    // Revalidate the eligible provider/model set and explicit allowlist, but
    // don't invalidate a semantic decision just because a sibling account
    // changes. Rules still selects a current eligible account on every call.
    const targets = [
      ...new Set(candidates.map((item) => JSON.stringify([item.provider, item.model]))),
    ].sort();
    return opaqueTokenFingerprint(
      JSON.stringify([
        scope.apiKeyId,
        scope.conversationId,
        scope.comboId,
        config,
        Object.entries(options).sort(([a], [b]) => a.localeCompare(b)),
        targets,
        decision.apiKeyAllowedConnections?.slice().sort() ?? null,
        turn.source,
        turn.messageId ?? turn.index,
        turn.fullStateDigest ?? null,
        turn.state,
        prepared.phase ?? null,
        prepared.weights,
      ]),
      { key: this.taskKeySecret }
    );
  }

  private fallbackDecision(
    pool: ProviderCandidate[],
    context: RoutingContext,
    reason: string,
    kind?: string,
    detail?: string,
    phase?: TaskPhaseSignal
  ): RoutingDecision {
    recordDecisionMetric(context.decision?.comboName, { kind: "fallback", reason });
    const candidates = ordinaryDecisionCandidates(
      pool,
      getDecisionOnlyModels(context.decision?.config)
    );
    if (!candidates.length)
      throw new Error(
        "[decision] No ordinary fallback candidates; decision-only models require an accepted decision"
      );
    const decision = this.fallback.select(candidates, context);
    const label = kind ? `decision(${kind})` : "decision";
    return {
      ...decision,
      ...(kind === "systemone" && phase && { observedTaskPhase: phase.phase }),
      reason: `${label}: fallback (${reason}); ${detail ? `${detail}; ` : ""}${decision.reason}`,
    };
  }
}
