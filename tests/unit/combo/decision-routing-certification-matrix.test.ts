/**
 * Deterministic routing certification matrix for the quality-cost/Jev policy.
 * Asserts acceptable model sets and safety invariants, not traffic targets.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { assessedMenu, composeJevDecision, effectiveChoice } from "../../../open-sse/services/decision/compositeRouting.ts";
import { adaptiveFallbackPool, classifyTaskRisk, type AdaptiveSignals } from "../../../open-sse/services/decision/adaptiveRouting.ts";
import { decisionRejectionReason } from "../../../open-sse/services/decision/policy.ts";
import { classifyTaskPhase } from "../../../open-sse/services/decision/taskPhase.ts";
import { getModePack } from "../../../open-sse/services/autoCombo/modePacks.ts";
import { normalizeScoringWeights, type ProviderCandidate, type ScoringFactors } from "../../../open-sse/services/autoCombo/scoring.ts";
import type { DecisionChoiceSuccess, JevAssessment, JevScore } from "../../../open-sse/services/decision/types.ts";
import type { DecisionRoutingConfig } from "../../../open-sse/services/decision/schema.ts";

const MODELS = ["eco", "arch", "adv", "fe", "research", "std"] as const;
type ModelId = (typeof MODELS)[number];

const factors = (overrides: Partial<ScoringFactors>): ScoringFactors => ({
  quota: 1, health: 1, costInv: 0.5, latencyInv: 0.5, taskFit: 0.5,
  stability: 1, tierPriority: 0.5, tierAffinity: 0.5, specificityMatch: 0.5,
  contextAffinity: 0.5, cacheAffinity: 0, sessionAvailability: 1,
  resetWindowAffinity: 0.5, connectionDensity: 0.5, quality: 0.5, reliability: 1,
  ...overrides,
});

function candidate(model: ModelId, cost: number): ProviderCandidate {
  return {
    provider: `p-${model}`, model, connectionId: `conn-${model}`,
    quotaRemaining: 90, quotaTotal: 100, circuitBreakerState: "CLOSED",
    costPer1MTokens: cost, p95LatencyMs: 500, latencyStdDev: 0, errorRate: 0,
  };
}

const candidates: Record<ModelId, ProviderCandidate> = {
  eco: candidate("eco", 0.5), arch: candidate("arch", 20), adv: candidate("adv", 12),
  fe: candidate("fe", 8), research: candidate("research", 4), std: candidate("std", 3),
};

const signals: AdaptiveSignals[] = [
  { candidate: candidates.eco, score: 0.8, factors: factors({ costInv: 0.95, quality: 0.65, taskFit: 0.55 }) },
  { candidate: candidates.arch, score: 0.75, factors: factors({ costInv: 0.05, quality: 0.95, taskFit: 0.9 }) },
  { candidate: candidates.adv, score: 0.74, factors: factors({ costInv: 0.15, quality: 0.9, taskFit: 0.88 }) },
  { candidate: candidates.fe, score: 0.7, factors: factors({ costInv: 0.4, quality: 0.85, taskFit: 0.82 }) },
  { candidate: candidates.research, score: 0.6, factors: factors({ costInv: 0.5, quality: 0.75, taskFit: 0.72 }) },
  { candidate: candidates.std, score: 0.55, factors: factors({ costInv: 0.6, quality: 0.65, taskFit: 0.6 }) },
];

const config: DecisionRoutingConfig = {
  decider: "systemone",
  decisionMethod: "multi",
  economyModel: "eco",
  strategicModel: "arch",
  modelRoles: { adv: "advanced", fe: "specialist", research: "research" },
  minConfidence: 0.5,
};

const costFirst = normalizeScoringWeights({ costInv: 1 });
const qualityFirst = normalizeScoringWeights({ quality: 1 });
const qualityCost = getModePack("quality-cost-balanced")!;

const score = (value: number): JevScore => ({ score: value, confidence: 0.9 });

function assessment(input: {
  intent: string;
  complexity?: number;
  risk?: number;
  advanced?: number;
  adequacy?: Partial<Record<ModelId, number>>;
  fit?: Partial<Record<ModelId, number>>;
}): JevAssessment {
  const a = input.adequacy ?? {};
  const f = input.fit ?? {};
  return {
    intent: input.intent,
    complexity: score(input.complexity ?? 0.2),
    risk: score(input.risk ?? 0.1),
    advanced: input.advanced ?? 0.1,
    models: Object.fromEntries(MODELS.map((model) => [
      model,
      { adequacy: a[model] ?? 0.9, fit: { score: f[model] ?? 0.8, confidence: 0.9 } },
    ])),
  };
}

function answer(
  rawChoice: ModelId,
  typed: JevAssessment,
  confidence = 0.9
): DecisionChoiceSuccess {
  const rest = (1 - 0.8) / (MODELS.length - 1);
  return {
    ok: true,
    choice: rawChoice,
    confidence,
    latencyMs: 5,
    probabilities: Object.fromEntries(MODELS.map((model) => [model, model === rawChoice ? 0.8 : rest])),
    assessment: typed,
  };
}

function decide(
  rawAnswer: DecisionChoiceSuccess,
  weights = qualityCost,
  routing: DecisionRoutingConfig = config,
  localRisk = "unknown" as const,
  continuationPhase?: string
) {
  return composeJevDecision(
    rawAnswer,
    Object.fromEntries(MODELS.map((model) => [model, `Model ${model}`])),
    routing,
    signals,
    weights,
    localRisk,
    continuationPhase
  );
}

test("routine Spanish work returns to Economy when cost and adequacy support it", () => {
  const text = "Corrige un comentario simple";
  const phase = classifyTaskPhase(text);
  assert.equal(phase, "implementation");
  assert.equal(classifyTaskRisk(text, phase), "routine");
  const result = decide(
    answer("eco", assessment({ intent: "implementation", complexity: 0.1, risk: 0.05, advanced: 0.05 })),
    costFirst,
    config,
    "routine"
  );
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.composite?.risk, "routine");
  assert.equal(effectiveChoice(result), "eco");
  assert.equal(decisionRejectionReason(result, Object.fromEntries(MODELS.map((m) => [m, m])), 0.5, config), null);
});

test("inadequate economy is gated in the advisory comparison only", () => {
  // Give the economy candidate an optimistic raw answer plus optimistic fit;
  // the advisory adequacy gate must still exclude it, without vetoing Choice.
  const result = decide(
    answer("eco", assessment({ intent: "implementation", adequacy: { eco: 0.5 }, fit: { eco: 1 } })),
    costFirst,
    config,
    "routine"
  );
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.notEqual(result.composite?.selected, "eco");
  assert.ok(!Object.hasOwn(result.composite?.scores ?? {}, "eco"));
});

test("complex engineering, migrations, security and concurrency exclude Economy", () => {
  const prompts = [
    "Implement a concurrency-safe production database migration with data loss protection",
    "Fix authentication vulnerability and race condition in the payment worker",
    "Implementa una migración segura de producción sin pérdida de datos",
  ];
  for (const prompt of prompts) {
    const phase = classifyTaskPhase(prompt);
    assert.equal(classifyTaskRisk(prompt, phase), "elevated", prompt);
    const result = decide(
      answer("arch", assessment({
        intent: phase, complexity: 0.9, risk: 0.75, advanced: 0.8,
        adequacy: { eco: 0.99, arch: 0.97, adv: 0.96, fe: 0.8, research: 0.8, std: 0.8 },
        fit: { eco: 0.8, arch: 0.95, adv: 0.93, fe: 0.7, research: 0.7, std: 0.7 },
      })),
      qualityCost,
      config,
      "elevated"
    );
    assert.ok(result.ok, prompt);
    if (!result.ok) continue;
    assert.equal(result.composite?.risk, "elevated", prompt);
    const selected = effectiveChoice(result);
    assert.ok(selected === "arch" || selected === "adv", `${prompt} selected ${selected}`);
    assert.notEqual(selected, "eco");
    assert.equal(Object.hasOwn(result.composite?.scores ?? {}, "eco"), false);
  }
});

test("architecture prefers the strategic role and elevated fallback honors role and decision-only policy", () => {
  assert.equal(classifyTaskPhase("Design the system architecture"), "architecture");
  const result = decide(
    answer("arch", assessment({ intent: "architecture", complexity: 0.85, risk: 0.4, advanced: 0.7 })),
    qualityFirst,
    config,
    "elevated"
  );
  assert.ok(result.ok);
  if (result.ok) {
    assert.equal(effectiveChoice(result), "arch");
    assert.equal(result.composite?.risk, "elevated");
  }
  assert.equal(adaptiveFallbackPool(signals, config, "elevated", "architecture")[0].model, "arch");
  const protectedFallback = adaptiveFallbackPool(
    signals,
    { ...config, decisionOnlyModels: ["arch"] },
    "elevated",
    "architecture"
  );
  assert.equal(protectedFallback[0]?.model, "adv");
  assert.equal(protectedFallback.some((item) => item.model === "arch"), false);
});

test("fresh risky tasks stay elevated while confirmed routine continuations can de-escalate", () => {
  const riskyText = "Fix the security vulnerability";
  assert.equal(classifyTaskRisk(riskyText, "implementation"), "elevated");
  const lowTyped = assessment({
    intent: "testing", complexity: 0.2, risk: 0.1, advanced: 0.1,
    adequacy: { eco: 0.8, arch: 0.95, adv: 0.95, fe: 0.9, research: 0.9, std: 0.9 },
  });
  const fresh = decide(answer("arch", lowTyped), qualityCost, config, "elevated");
  assert.ok(fresh.ok);
  if (fresh.ok) {
    assert.equal(fresh.composite?.risk, "elevated");
    assert.notEqual(effectiveChoice(fresh), "eco");
  }
  const routineToolCall = decide(answer("arch", lowTyped), qualityCost, config, "elevated", "routine");
  assert.ok(routineToolCall.ok);
  if (routineToolCall.ok) {
    // Intent does not match the routine transition, so elevated risk is preserved.
    assert.equal(routineToolCall.composite?.risk, "elevated");
    assert.notEqual(effectiveChoice(routineToolCall), "eco");
  }
  const confirmedTesting = decide(
    answer("arch", assessment({ intent: "testing", complexity: 0.2, risk: 0.1, advanced: 0.1 })),
    costFirst,
    config,
    "elevated",
    "testing"
  );
  assert.ok(confirmedTesting.ok);
  if (confirmedTesting.ok) {
    assert.equal(confirmedTesting.composite?.risk, "routine");
    assert.equal(effectiveChoice(confirmedTesting), "arch");
    assert.equal(confirmedTesting.composite?.selected, "eco");
  }
});

test("read-only research and frontend specialist models are retained without hard-coding", () => {
  const menu = assessedMenu(signals, config);
  for (const model of ["eco", "arch", "adv", "fe", "research"]) assert.ok(menu.includes(model), model);
  assert.ok(menu.length <= 12);
  const limited = assessedMenu(signals, { ...config, maxCandidates: 5 });
  assert.equal(limited.length, 5);
  assert.ok(limited.includes("fe"));
  assert.ok(limited.includes("research"));

  const research = decide(
    answer("research", assessment({
      intent: "research", complexity: 0.8, risk: 0.2, advanced: 0.7,
      adequacy: { research: 0.98, eco: 0.9, arch: 0.9, adv: 0.9, fe: 0.9, std: 0.9 },
      fit: { research: 1, eco: 0.7, arch: 0.8, adv: 0.8, fe: 0.8, std: 0.7 },
    })),
    qualityFirst
  );
  assert.ok(research.ok);
  if (research.ok) assert.equal(effectiveChoice(research), "research");

  const frontendWeights = normalizeScoringWeights({ quality: 0.5, taskFit: 0.5 });
  const frontend = decide(
    answer("fe", assessment({
      intent: "implementation",
      adequacy: { fe: 0.97, eco: 0.85, arch: 0.85, adv: 0.85, research: 0.85, std: 0.85 },
      fit: { fe: 1, eco: 0.6, arch: 0.6, adv: 0.6, research: 0.6, std: 0.6 },
    })),
    frontendWeights
  );
  assert.ok(frontend.ok);
  if (frontend.ok) assert.equal(effectiveChoice(frontend), "fe");
});

test("long context alone is not elevated complexity; optional fields preserve risk rules", () => {
  const longResearch = `Inventory ${"context ".repeat(2000)}`;
  assert.equal(classifyTaskRisk(longResearch, classifyTaskPhase(longResearch)), "unknown");
  const testing = classifyTaskRisk("Run unit tests and typecheck", classifyTaskPhase("Run unit tests and typecheck"));
  assert.equal(testing, "routine");
  const unknownRisk = classifyTaskRisk("Read the documentation", classifyTaskPhase("Read the documentation"));
  assert.notEqual(unknownRisk, "elevated");
});

test("fallback excludes protected and verified-poor models while staying bounded", () => {
  const protectedConfig = { ...config, decisionOnlyModels: ["arch"] as string[] };
  const poorAdv = signals.map((signal) =>
    signal.candidate.model === "adv"
      ? { ...signal, semantic: 0.1, semanticConfidence: 0.9 }
      : signal
  );
  const pool = adaptiveFallbackPool(poorAdv, protectedConfig, "elevated", "architecture");
  assert.ok(pool.length > 0);
  assert.equal(pool.some((item) => item.model === "arch" || item.model === "adv"), false);
  const onlyProtected = adaptiveFallbackPool(
    signals.filter((signal) => signal.candidate.model === "arch"),
    { ...config, decisionOnlyModels: ["arch"] },
    "elevated"
  );
  assert.deepEqual(onlyProtected, []);
});

test("every weighted pack produces finite bounded scores", () => {
  const packs = ["quality-cost-economy", "quality-cost-balanced", "quality-cost-quality"].map((name) => getModePack(name)!);
  for (const weights of packs) {
    const result = decide(
      answer("arch", assessment({ intent: "implementation", complexity: 0.5, risk: 0.3, advanced: 0.4 })),
      weights
    );
    assert.ok(result.ok);
    if (!result.ok) continue;
    const scores = Object.values(result.composite?.scores ?? {});
    assert.ok(scores.length > 0);
    assert.ok(scores.every((value) => Number.isFinite(value) && value >= 0 && value <= 1));
  }
});
