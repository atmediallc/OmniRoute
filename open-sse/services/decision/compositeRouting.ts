/** Compose native Jev judgments with the existing deterministic scorer. */
import {
  calculateScore,
  normalizeScoringWeights,
  type ScoringWeights,
} from "../autoCombo/scoring.ts";
import type { DecisionChoiceResult, DecisionChoiceSuccess, JevAssessment } from "./types.ts";
import type { DecisionRoutingConfig } from "./schema.ts";
import type { AdaptiveSignals, TaskRisk } from "./adaptiveRouting.ts";
import { MAX_ASSESSED_MODELS } from "./jevAssessment.ts";
import { decisionRejectionReason, validatedDecisionProbabilities } from "./policy.ts";

const MIN_WEIGHTED_MARGIN = 0.03;
const isUnit = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

export function decisionMethod(config: DecisionRoutingConfig): "choice" | "shadow" | "multi" {
  return config.decider === "systemone" ? config.decisionMethod ?? "choice" : "choice";
}

/** Retain eligible role diversity, then fill by existing score. */
export function assessedMenu(
  signals: readonly AdaptiveSignals[],
  config: DecisionRoutingConfig
): string[] {
  const limit = Math.min(MAX_ASSESSED_MODELS, config.maxCandidates ?? MAX_ASSESSED_MODELS);
  const sorted = [...signals]
    .filter(({ candidate }) => candidate.circuitBreakerState !== "OPEN")
    .sort((a, b) => b.score - a.score);
  const menu = new Set<string>();
  const add = (id: string | undefined) => {
    if (id && menu.size < limit && sorted.some(({ candidate }) => candidate.model === id)) {
      menu.add(id);
    }
  };
  add(config.economyModel);
  add(config.strategicModel);
  for (const role of ["advanced", "large-scale", "specialist", "research"]) {
    add(sorted.find(({ candidate }) => config.modelRoles?.[candidate.model] === role)?.candidate.model);
  }
  for (const { candidate } of sorted) add(candidate.model);
  return [...menu];
}

function assessRisk(
  assessment: JevAssessment | undefined,
  localRisk: TaskRisk,
  continuationPhase?: string
): TaskRisk {
  // Missing optional evidence is not itself evidence of elevated risk.
  if (!assessment) return localRisk;
  const { intent, risk, complexity, advanced } = assessment;
  const confirmedRoutine =
    (continuationPhase === "routine" || continuationPhase === "testing") &&
    intent === continuationPhase &&
    risk.confidence >= 0.7 && risk.score <= 0.2 &&
    complexity.confidence >= 0.5 && complexity.score <= 1 / 3 &&
    advanced <= 0.25;
  if (
    (localRisk === "elevated" && !confirmedRoutine) ||
    risk.confidence < 0.35 || risk.score >= 0.5 ||
    advanced >= 0.65 || complexity.score >= 0.7
  ) return "elevated";
  if (
    risk.score <= 0.3 && risk.confidence >= 0.5 &&
    complexity.confidence >= 0.35 && complexity.score <= 1 / 3 &&
    advanced <= 0.35 && intent !== "unknown"
  ) return "routine";
  return "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validAssessment(value: JevAssessment | undefined): value is JevAssessment {
  if (!value || typeof value !== "object" || typeof value.intent !== "string") return false;
  if (!isRecord(value.risk) || !isRecord(value.complexity) || !isRecord(value.models)) return false;
  return isUnit(value.risk.score) && isUnit(value.risk.confidence) &&
    isUnit(value.complexity.score) && isUnit(value.complexity.confidence) &&
    isUnit(value.advanced);
}

function validModelEvidence(value: unknown): value is JevAssessment["models"][string] {
  return isRecord(value) && isUnit(value.adequacy) &&
    isRecord(value.fit) && isUnit(value.fit.score) && isUnit(value.fit.confidence);
}

/** Compare weighted scores for diagnostics. Neither mode can override or veto
 * an accepted native Choice; local gates apply only to this comparison. */
export function composeJevDecision(
  result: DecisionChoiceResult,
  options: Record<string, string>,
  config: DecisionRoutingConfig,
  signals: readonly AdaptiveSignals[],
  weights: ScoringWeights | undefined,
  localRisk: TaskRisk,
  continuationPhase?: string
): DecisionChoiceResult {
  const mode = decisionMethod(config);
  if (mode === "choice" || !result.ok) return result;
  const answer = result as DecisionChoiceSuccess;
  const assessment = validAssessment(answer.assessment) ? answer.assessment : undefined;
  const distribution = validatedDecisionProbabilities(answer, options);
  const risk = assessRisk(assessment, localRisk, continuationPhase);
  const empty = { mode, risk, scores: {} };
  if (
    !distribution || !Object.hasOwn(options, answer.choice) ||
    !isUnit(answer.confidence) ||
    distribution[answer.choice] + 1e-6 < Math.max(...Object.values(distribution))
  ) return { ...answer, composite: { ...empty, abstention: "invalid_choice_distribution" } };
  if (!assessment) return { ...answer, composite: { ...empty, abstention: "missing_assessment" } };

  const restricted = new Set(config.decisionOnlyModels ?? []);
  const rawAccepted = !decisionRejectionReason(
    { ...answer, composite: undefined },
    options,
    config.minConfidence ?? 0.5,
    config
  );
  const scored = new Map<string, number>();
  const normalized = normalizeScoringWeights(weights);
  for (const signal of signals) {
    const { candidate, factors, semantic, semanticConfidence } = signal;
    const id = candidate.model;
    const evidence = Object.hasOwn(assessment.models, id) ? assessment.models[id] : undefined;
    if (
      !factors || !Object.hasOwn(options, id) || !validModelEvidence(evidence) ||
      candidate.circuitBreakerState === "OPEN"
    ) continue;

    const protectedModel = restricted.has(id);
    const floor = protectedModel ? 0.90 : risk === "routine" ? 0.72 : 0.85;
    const confidenceFloor = Math.max(
      protectedModel || risk !== "routine" ? 0.5 : 0.35,
      config.confidenceFloor ?? 0
    );
    if (
      evidence.adequacy < floor || evidence.fit.confidence < confidenceFloor ||
      evidence.fit.score + 1e-9 < (risk === "routine" ? 0.5 : 2 / 3)
    ) continue;
    if (protectedModel && (answer.choice !== id || !rawAccepted)) continue;
    if (id === config.economyModel && risk !== "routine" && assessment.advanced >= 0.65) continue;
    // Strong negative evaluator evidence must not be erased by optimistic Jev estimates.
    if (semantic !== undefined && (semanticConfidence ?? 0) >= 0.7 && semantic < 0.35) continue;

    const measured = semantic === undefined
      ? evidence.adequacy
      : 0.5 + (semanticConfidence ?? 0) * (semantic - 0.5);
    const quality = semantic === undefined ? evidence.adequacy : (evidence.adequacy + measured) / 2;
    const taskFit = 0.5 + evidence.fit.confidence * (evidence.fit.score - 0.5);
    const score = calculateScore({ ...factors, quality, taskFit }, normalized);
    scored.set(id, Math.max(scored.get(id) ?? 0, score));
  }
  const ranked = [...scored].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const winner = ranked[0];
  let selected: string | undefined = winner?.[0];
  if (risk !== "routine" && ranked.length > 1 && winner[1] - ranked[1][1] < MIN_WEIGHTED_MARGIN) {
    selected = undefined;
  }
  const economyScore = config.economyModel ? scored.get(config.economyModel) : undefined;
  if (risk === "routine" && winner && economyScore !== undefined && winner[1] - economyScore <= MIN_WEIGHTED_MARGIN) {
    selected = config.economyModel;
  }
  return {
    ...answer,
    composite: {
      mode, risk, scores: Object.fromEntries(ranked),
      ...(selected ? { selected } : { abstention: ranked.length ? "close_scores" as const : "no_qualified_candidates" as const }),
    },
  };
}

/** Call only after acceptance. Jev owns model selection; Rules owns account selection. */
export function effectiveChoice(answer: DecisionChoiceSuccess): string {
  return answer.choice;
}
