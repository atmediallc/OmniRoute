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
  type DecisionUserTurn,
} from "../decision/menu.ts";
import type { DecisionRoutingConfig } from "../decision/schema.ts";
import {
  decisionRejectionReason,
  validatedDecisionProbabilities,
  buildSemanticRanking,
  phaseDecisionInstructions,
} from "../decision/policy.ts";
import { analyzeTaskPhase, type TaskPhaseSignal } from "../decision/taskPhase.ts";
import { decisionDepth } from "../decision/scope.ts";
import { getDecisionOnlyModels, ordinaryDecisionCandidates } from "../decision/modelPolicy.ts";
import type {
  Decider,
  DecisionChoiceSuccess,
} from "../decision/types.ts";
import type { ProviderCandidate } from "./scoring.ts";
import { normalizeScoringWeights } from "./scoring.ts";
import { isAdaptiveCodingPack } from "./modePacks.ts";
import { adaptiveDecisionHint, adaptiveFallbackPool, buildAdaptiveSignals, classifyTaskRisk, type TaskRisk } from "../decision/adaptiveRouting.ts";
import { assessedMenu, composeJevDecision, decisionMethod, effectiveChoice } from "../decision/compositeRouting.ts";
import { MAX_ASSESSED_MODELS } from "../decision/jevAssessment.ts";
import type { RouterStrategy, RoutingContext, RoutingDecision } from "./routerStrategy.ts";

export const DECISION_ROUTER_FLAG = "COMBO_DECISION_ROUTER_ENABLED";

const TASK_DECISION_TTL_MS = 15 * 60 * 1000;
const MAX_TASK_DECISIONS = 1024;
const TASK_RECOVERY_TTL_MS = 120_000;
const TASK_RECOVERY_FAILURE_THRESHOLD = 2;
type ChosenModel = Pick<DecisionChoiceSuccess, "choice" | "confidence" | "backendModel"> & {
  probabilities?: Record<string, number>;
  composite?: DecisionChoiceSuccess["composite"];
  rawChoice?: string;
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
      adaptiveRisk?: TaskRisk;
      adaptiveWeights?: RoutingContext["weights"];
      signals?: ReturnType<typeof buildAdaptiveSignals>;
      evidenceSignature?: string;
    };

/**
 * A genuinely ambiguous distribution can still rule out irrelevant models.
 * Keep Rules in charge of the choice; never accept an isolated below-threshold
 * winner, malformed distribution or unknown model as a semantic decision.
 */
function lowConfidenceShortlist(
  candidates: ProviderCandidate[],
  options: Record<string, string>,
  answer: DecisionChoiceSuccess
): ProviderCandidate[] {
  const distribution = validatedDecisionProbabilities(answer, options);
  if (!distribution) return candidates;
  const probabilities = Object.entries(distribution);
  const max = Math.max(...probabilities.map(([, p]) => p));
  const plausible = new Set(
    probabilities.filter(([, p]) => p >= 0.2 && p >= max - 0.15).map(([model]) => model)
  );
  if (plausible.size < 2 || !plausible.has(answer.choice)) return candidates;
  return candidates.filter((item) => plausible.has(item.model));
}

/** Score rounded to four decimals for the log. */
function formatScore(value: number): string {
  return String(Number(value.toFixed(4)));
}

export class DecisionStrategyImpl implements RouterStrategy {
  readonly name = "decision";
  readonly description =
    "Asks the configured decider (TypeSafe, an operator URL or one of the combo's own models) which model in the pool fits the request; connection choice and every failure fall back to the rules strategy";

  private readonly fallback: RouterStrategy;
  private readonly isEnabled: () => boolean;
  private readonly createDecider: NonNullable<DecisionStrategyOptions["createDecider"]>;
  private readonly taskDecisions = lruMap<CachedTaskDecision>(MAX_TASK_DECISIONS);
  private readonly taskKeySecret = randomBytes(32);
  private readonly flights = new DecisionSingleFlight();
  private readonly taskGenerations = lruMap<symbol>(MAX_TASK_DECISIONS);
  private readonly resultChoices = new WeakMap<DecisionChoiceSuccess, ChosenModel>();

  constructor(options: DecisionStrategyOptions) {
    this.fallback = options.fallback;
    this.isEnabled =
      options.isEnabled ?? (() => isRegisteredFeatureFlagEnabled(DECISION_ROUTER_FLAG));
    this.createDecider = options.createDecider ?? createDeciderForConfig;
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
    const { config, decision, options, turn, menuSize, phase, adaptiveRisk } = prepared;
    const kind = config.decider;
    const metricName = decision.comboName;
    if (phase) recordDecisionMetric(metricName, { kind: "phase", phase: phase.phase });
    const decisionOnly = getDecisionOnlyModels(decision.config);
    const ttlMs =
      config.taskCacheMinutes === undefined ? TASK_DECISION_TTL_MS : config.taskCacheMinutes * 60_000;
    const taskKey = ttlMs > 0 ? this.taskDecisionKey(prepared, candidates) : null;
    const cached =
      taskKey && turn.continuation && !decision.signal?.aborted
        ? this.taskDecisions.get(taskKey)
        : undefined;
    const reused = !!cached && cached.expiresAt > Date.now();
    let chosen: ChosenModel;
    let joined = false;
    if (reused && cached) {
      chosen = cached.chosen;
      recordDecisionMetric(metricName, { kind: "reused" });
    } else {
      const method = decisionMethod(config);
      const signals = prepared.signals ?? [];
      const baseInstructions = phaseDecisionInstructions(config, context, phase?.phase, options);
      const instructions = adaptiveRisk
        ? [baseInstructions, adaptiveDecisionHint(signals, options, adaptiveRisk, context)].filter(Boolean).join(" ")
        : baseInstructions;
      const execute = async (signal: AbortSignal | null | undefined) => {
        // The producer owns the generation and cache write, not each waiter.
        // This prevents older results or cancelled callers from overwriting
        // a later classification of the same task.
        const generation = Symbol();
        if (taskKey && !signal?.aborted) {
          this.taskGenerations.set(taskKey, generation);
          const previous = this.taskDecisions.get(taskKey);
          if (previous) this.taskDecisions.set(taskKey, { ...previous, expiresAt: 0 });
        }
        const rawResult = await this.createDecider(config, decision)({
          state: turn.state,
          options,
          instructions,
          ...(method !== "choice" && menuSize <= MAX_ASSESSED_MODELS ? { assessment: { phase: phase?.phase, structured: method === "multi", ...(config.contextAware ? { estimatedInputTokens: context.estimatedInputTokens, requestHasTools: context.requestHasTools } : {}) } } : {}),
          signal,
        });
        const result = composeJevDecision(rawResult, options, config, signals, context.weights, classifyTaskRisk(turn.state, phase?.phase), turn.continuation && phase && phase.boundary !== turn.index ? phase.phase : undefined);
        if (result.ok && result.usage) recordDecisionMetric(metricName, { kind: "usage", ...result.usage });
        if (result.ok && result.composite) recordDecisionMetric(metricName, { kind: "comparison", outcome: !result.composite.selected ? "abstain" : result.composite.selected === result.choice ? "agree" : "differ" });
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
      const flightKey = taskKey && config.decider !== "combo-model"
        ? opaqueTokenFingerprint(JSON.stringify([taskKey, instructions]), { key: this.taskKeySecret })
        : null;
      const started = Date.now();
      const flight = flightKey
        ? await this.flights.run(flightKey, decision.signal, clampDecisionTimeout(config.timeoutMs), execute)
        : { result: await execute(decision.signal), joined: false };
      joined = flight.joined;
      const result = flight.result;
      recordDecisionMetric(metricName, joined
        ? { kind: "coalesced" }
        : { kind: "fresh", latencyMs: Date.now() - started });
      if (decision.signal?.aborted) {
        return this.fallbackDecision(candidates, context, "refused", kind);
      }
      const rejected = decisionRejectionReason(result, options, config.minConfidence, config);
      if (rejected) {
        if (rejected === "low_confidence" && result.ok) {
          const answer = result as DecisionChoiceSuccess;
          const shortlist = lowConfidenceShortlist(candidates, options, answer);
          const ordinaryShortlist = ordinaryDecisionCandidates(shortlist, decisionOnly);
          // An explicit economy fallback is evaluated against the full eligible
          // ordinary pool, not a semantic shortlist that may omit it.
          const preferred = config.economyModel && candidates.some(
            (item) => item.model === config.economyModel && !decisionOnly.has(item.model) && item.circuitBreakerState !== "OPEN"
          );
          const fallbackPool = adaptiveRisk || preferred || !ordinaryShortlist.length ? candidates : ordinaryShortlist;
          const distribution = validatedDecisionProbabilities(answer, options);
          const detail = `confidence=${formatScore(answer.confidence)}; minimum=${config.minConfidence}; shortlist=${new Set(shortlist.map((item) => item.model)).size}/${menuSize}${answer.composite ? `; comparison=${answer.composite.abstention ?? "scored"}` : ""}${
            config.phaseAware
              ? `; phase=${phase?.phase ?? "unknown"}; preferred=${JSON.stringify(answer.choice)}; probabilities=${JSON.stringify(distribution ?? {})}`
              : ""
          }`;
          const picked = this.fallbackDecision(
            fallbackPool,
            context,
            rejected,
            kind,
            answer.composite?.mode === "multi" ? answer.composite.risk : undefined,
            detail
          );
          recordDecisionMetric(metricName, { kind: "rejectedChoice", model: answer.choice });
          return picked;
        }
        return this.fallbackDecision(candidates, context, rejected, kind);
      }
      const answer = result as DecisionChoiceSuccess;
      chosen = this.resultChoices.get(answer) ?? this.toChosen(answer, config, options);
    }

    const entry = taskKey ? this.taskDecisions.get(taskKey) : undefined;
    const recovery = reused ? cached?.recovery : undefined;
    const recoveryCandidates =
      recovery && recovery.expiresAt > Date.now()
        ? candidates.filter(
            (item) => !decisionOnly.has(item.model) && item.model === recovery.model && item.provider === recovery.provider &&
              item.circuitBreakerState !== "OPEN"
          )
        : [];
    const recovering = recoveryCandidates.length > 0;
    const matching = recovering
      ? recoveryCandidates
      : candidates.filter((item) => item.model === chosen.choice);
    if (!matching.length) return this.fallbackDecision(candidates, context, "out_of_menu", kind);
    const picked = this.fallback.select(matching, context);
    recordDecisionMetric(metricName, { kind: "accepted", model: chosen.choice, confidence: chosen.confidence });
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
              !candidates.some((item) =>
                item.provider === winner.provider && item.model === winner.model &&
                item.circuitBreakerState !== "OPEN"
              )
            ) return false;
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
    const model = chosen.backendModel
      ? `; decision model ${JSON.stringify(chosen.backendModel)}`
      : "";
    return {
      ...picked,
      strategy: this.name,
      preserveDecisionOrder: config.decider === "systemone" || config.preserveDecisionOrder === true || decisionOnly.size > 0,
      acceptedDecisionModel: recovering ? undefined : chosen.choice,
      ranking: config.semanticFailover && chosen.probabilities
        ? buildSemanticRanking(candidates, chosen.probabilities)
        : undefined,
      recordTaskRecovery,
      candidatesConsidered: candidates.length,
      reason: `decision(${kind}): selected ${chosen.choice} from ${menuSize}; confidence ${formatScore(
        chosen.confidence
      )}${model}${reused ? "; task decision reused" : joined ? "; task decision coalesced" : ""}${recovering ? `; task recovery affinity ${picked.provider}/${picked.model}` : ""}${phase ? `; phase=${phase.phase}; probabilities=${JSON.stringify(chosen.probabilities ?? {})}` : ""}${chosen.composite ? `; composite=${chosen.composite.mode}; rawChoice=${JSON.stringify(chosen.rawChoice)}; weighted=${JSON.stringify(chosen.composite.selected ?? null)}; risk=${chosen.composite.risk}; comparison=${chosen.composite.abstention ?? "scored"}` : ""} (${picked.reason})`,
    };
  }

  private toChosen(
    answer: DecisionChoiceSuccess,
    config: DecisionRoutingConfig,
    options: Record<string, string>
  ): ChosenModel {
    return {
      choice: effectiveChoice(answer),
      confidence: answer.confidence,
      backendModel: answer.backendModel,
      composite: answer.composite,
      rawChoice: answer.choice,
      probabilities: config.semanticFailover || config.phaseAware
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
    const { config } = resolved;
    const method = decisionMethod(config);
    const turn = extractDecisionUserTurn(
      decision.body ?? { messages: context.messages },
      (text) => opaqueTokenFingerprint(text, { key: this.taskKeySecret })
    );
    if (!turn) return { skip: "no_user_text", kind: config.decider };
    const adaptive = isAdaptiveCodingPack(context.modePack);
    // Shadow evaluates the comparison only: it must not change instructions or
    // fallback policy as if this were an adaptive or weighted decision.
    const adaptivePolicy = adaptive || method === "multi";
    const effectiveConfig = adaptivePolicy && config.phaseAware === undefined ? { ...config, phaseAware: true } : config;
    const phase = effectiveConfig.phaseAware ? analyzeTaskPhase(decision.body ?? { messages: context.messages }, turn) : undefined;
    const signals = adaptive || method !== "choice"
      ? buildAdaptiveSignals(candidates, context, undefined, Date.now(), phase?.phase)
      : [];
    const menu = method === "multi" ? assessedMenu(signals, config) : buildDecisionMenu(candidates, config.maxCandidates);
    if (menu.length < 2) return { skip: "single_option", kind: config.decider };
    const options = describeDecisionMenu(menu, candidates, config.descriptions, config.includeModelCosts ?? adaptive);
    // Coarse buckets avoid invalidating on every minor metric fluctuation.
    const evidenceSignature = adaptive || method !== "choice" ? JSON.stringify(signals.filter(s=>menu.includes(s.candidate.model)).map(s=>[s.candidate.model, Math.round((s.semantic??0.5)*10), Math.round((s.operational??0.5)*10), Math.round(s.score*10)]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))) : undefined;
    return { config: effectiveConfig, decision, options, turn, menuSize: menu.length, phase, evidenceSignature, signals,
      ...(adaptivePolicy ? { adaptiveRisk: classifyTaskRisk(turn.state, phase?.phase) } : {}),
      ...(adaptive || method !== "choice" ? { adaptiveWeights: normalizeScoringWeights(context.weights) } : {}) };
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
    const targets = [...new Set(
      candidates.map((item) => JSON.stringify([item.provider, item.model]))
    )].sort();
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
        ...(prepared.evidenceSignature ? [prepared.evidenceSignature] : []),
        ...(prepared.adaptiveRisk ? [prepared.adaptiveRisk] : []),
        ...(prepared.adaptiveWeights ? [prepared.adaptiveWeights] : []),
      ]),
      { key: this.taskKeySecret }
    );
  }

  private fallbackDecision(
    pool: ProviderCandidate[],
    context: RoutingContext,
    reason: string,
    kind?: string,
    semanticRisk?: TaskRisk,
    detail?: string
  ): RoutingDecision {
    recordDecisionMetric(context.decision?.comboName, { kind: "fallback", reason });
    const candidates = ordinaryDecisionCandidates(pool, getDecisionOnlyModels(context.decision?.config));
    if (!candidates.length) throw new Error("[decision] No ordinary fallback candidates; decision-only models require an accepted decision");
    const resolved = context.decision?.config;
    const adaptive = reason !== "disabled" && this.isEnabled() && resolved?.valid && (isAdaptiveCodingPack(context.modePack) || decisionMethod(resolved.config) === "multi");
    let risk: TaskRisk | undefined;
    let preferred: ProviderCandidate[] = [];
    if (adaptive && resolved?.valid) {
      const body = context.decision?.body ?? { messages: context.messages };
      const turn = extractDecisionUserTurn(body);
      const phase = (resolved.config.phaseAware ?? true) && turn ? analyzeTaskPhase(body, turn).phase : undefined;
      // Abstention must not erase independently detected elevated risk.
      risk = semanticRisk ?? classifyTaskRisk(turn?.state ?? "", phase);
      preferred = adaptiveFallbackPool(buildAdaptiveSignals(candidates, context, undefined, Date.now(), phase), resolved.config, risk, phase);
    } else {
      const economy = reason !== "disabled" && resolved?.valid ? resolved.config.economyModel : undefined;
      preferred = economy ? candidates.filter((item) => item.model === economy && item.circuitBreakerState !== "OPEN") : [];
    }
    const decision = this.fallback.select(preferred.length ? preferred : candidates, context);
    const label = kind ? `decision(${kind})` : "decision";
    return { ...decision, ...(preferred.length ? { preserveDecisionOrder: true } : {}), reason: `${label}: fallback (${reason}); ${detail ? `${detail}; ` : ""}${risk ? `quality-cost risk=${risk}; ` : ""}${decision.reason}` };
  }
}
