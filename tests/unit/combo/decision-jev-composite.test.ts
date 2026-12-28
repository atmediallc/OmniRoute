import test from "node:test";
import assert from "node:assert/strict";
import { buildJevQuestions, parseJevAssessment } from "../../../open-sse/services/decision/jevAssessment.ts";
import { assessedMenu, composeJevDecision, effectiveChoice } from "../../../open-sse/services/decision/compositeRouting.ts";
import { decisionRejectionReason } from "../../../open-sse/services/decision/policy.ts";
import { DEFAULT_WEIGHTS, normalizeScoringWeights, type ProviderCandidate, type ScoringFactors } from "../../../open-sse/services/autoCombo/scoring.ts";
import { evaluateSystemOneChoice } from "../../../open-sse/services/typesafe/systemOne.ts";
import { estimateCatalogRequestCost, resolvePoolCosts } from "../../../open-sse/services/combo/candidateCost.ts";
import type { DecisionChoiceSuccess } from "../../../open-sse/services/decision/types.ts";
import type { AdaptiveSignals } from "../../../open-sse/services/decision/adaptiveRouting.ts";
import type { DecisionRoutingConfig } from "../../../open-sse/services/decision/schema.ts";

const menu = { cheap: "Ordinary low-cost execution", strong: "Advanced architecture and debugging" };
const questions = buildJevQuestions(menu, "routine");
const intentCriteria = questions.intent.type === "choice" ? Object.keys(questions.intent.criteria) : [];
const score = (level: number) => ({ type: "score", score: level, confidence: 1, probabilities: Object.fromEntries([0,1,2,3].map(i => [String(i), i === level ? 1 : 0])) });
const reply = () => ({
  model: "jev-1.16.0",
  answers: {
    route: { type: "choice", choice: "strong", probabilities: { cheap: 0.2, strong: 0.8 }, confidence: 0.8 },
    intent: { type: "choice", choice: "routine", probabilities: Object.fromEntries(intentCriteria.map(id => [id, id === "routine" ? 1 : 0])), confidence: 1 },
    complexity: score(0), risk: score(0), advanced: { type: "noul", noul: 0.1 },
    adequacy_0: { type: "noul", noul: 0.78 }, fit_0: score(2),
    adequacy_1: { type: "noul", noul: 0.97 }, fit_1: score(3),
  },
  usage: { input_tokens: 100, output_tokens: 12 },
});
const config: DecisionRoutingConfig = { decider: "systemone", decisionMethod: "multi", economyModel: "cheap", strategicModel: "strong", minConfidence: 0.5 };
function candidate(model: string): ProviderCandidate {
  return { provider: "p", model, connectionId: model, quotaRemaining: 100, quotaTotal: 100, circuitBreakerState: "CLOSED", costPer1MTokens: model === "cheap" ? 1 : 10, p95LatencyMs: 100, latencyStdDev: 0, errorRate: 0 };
}
function factors(cost: number): ScoringFactors {
  return { quota: 1, health: 1, costInv: cost, latencyInv: 0.5, taskFit: 0.5, stability: 1, tierPriority: 0.5, tierAffinity: 0.5, specificityMatch: 0.5, contextAffinity: 0.5, cacheAffinity: 0.5, sessionAvailability: 1, resetWindowAffinity: 0.5, connectionDensity: 0.5, quality: 0.5, reliability: 1 };
}
const signals: AdaptiveSignals[] = [{ candidate: candidate("cheap"), score: 0.8, factors: factors(0.95) }, { candidate: candidate("strong"), score: 0.7, factors: factors(0.05) }];
const weights = (factor: "quality" | "costInv") => normalizeScoringWeights(Object.fromEntries(Object.keys(DEFAULT_WEIGHTS).map(key => [key, key === factor ? 1 : 0])));
function answer(): DecisionChoiceSuccess {
  return { ok: true, choice: "strong", confidence: 0.8, latencyMs: 1, probabilities: { cheap: 0.2, strong: 0.8 }, assessment: parseJevAssessment(reply(), Object.keys(menu)) };
}

test("native questions share one request and preserve typed score normalization", async () => {
  let calls = 0;
  const result = await evaluateSystemOneChoice({ apiKey: "test", state: "Corrige un comentario", criteria: menu, assessment: { phase: "routine", structured: true }, fetchImpl: async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.state, { task: "Corrige un comentario", localPhaseHint: "routine" });
    assert.equal(body.questions.route.type, "choice");
    assert.equal(body.questions.risk.type, "score");
    assert.equal(body.questions.adequacy_0.type, "noul");
    assert.equal(Object.keys(body.questions).length, 9);
    return Response.json(reply());
  } });
  assert.equal(calls, 1);
  assert.ok(result.ok);
  if (result.ok) {
    assert.equal(result.assessment?.models.cheap.fit.score, 2/3);
    assert.equal(result.assessment?.models.strong.adequacy, 0.97);
    assert.equal(result.inputTokens, 100);
  }
});

test("missing optional assessments abstain only from comparison, never from valid Choice", () => {
  const response = reply();
  assert.ok(parseJevAssessment(response, Object.keys(menu)));
  response.answers.risk.score = 3;
  assert.equal(parseJevAssessment(response, Object.keys(menu)), undefined);
  const result = composeJevDecision({ ...answer(), assessment: undefined }, menu, config, signals, weights("costInv"), "routine");
  assert.equal(decisionRejectionReason(result, menu, 0.5, config), null);
});

test("dashboard weights affect advisory ranking; neither method overrides Choice", () => {
  const economical = composeJevDecision(answer(), menu, config, signals, weights("costInv"), "routine");
  const quality = composeJevDecision(answer(), menu, config, signals, weights("quality"), "routine");
  const shadow = composeJevDecision(answer(), menu, { ...config, decisionMethod: "shadow" }, signals, weights("costInv"), "routine");
  assert.ok(economical.ok && quality.ok && shadow.ok);
  if (economical.ok && quality.ok && shadow.ok) {
    assert.equal(effectiveChoice(economical), "strong");
    assert.equal(economical.composite?.selected, "cheap");
    assert.equal(quality.composite?.selected, "strong");
    assert.equal(effectiveChoice(quality), "strong");
    assert.equal(effectiveChoice(shadow), "strong");
    assert.equal(shadow.composite?.selected, "cheap");
  }
});

test("protected model requires accepted raw Choice, never advisory authorization", () => {
  const blocked = composeJevDecision({ ...answer(), choice: "cheap", probabilities: { cheap: 0.8, strong: 0.2 } }, menu, { ...config, decisionOnlyModels: ["strong"] }, signals, weights("quality"), "routine");
  assert.ok(blocked.ok);
  if (blocked.ok) assert.equal(effectiveChoice(blocked), "cheap");
  const ambiguous = composeJevDecision({ ...answer(), confidence: 0.2 }, menu, { ...config, decisionOnlyModels: ["strong"] }, signals, weights("quality"), "routine");
  assert.ok(ambiguous.ok);
  if (ambiguous.ok) {
    assert.equal(ambiguous.composite?.selected, "cheap");
    assert.equal(decisionRejectionReason(ambiguous, menu, 0.5, config), "low_confidence");
  }
});

test("a confirmed routine continuation can de-escalate prior risk, but not a fresh risky task", () => {
  const original = composeJevDecision(answer(), menu, config, signals, weights("costInv"), "elevated");
  const continuation = composeJevDecision(answer(), menu, config, signals, weights("costInv"), "elevated", "routine");
  assert.ok(original.ok && continuation.ok);
  if (original.ok && continuation.ok) {
    assert.equal(original.composite?.risk, "elevated");
    assert.equal(original.composite?.selected, "strong");
    assert.equal(continuation.composite?.risk, "routine");
    assert.equal(continuation.composite?.selected, "cheap");
  }
});

test("shortlist respects eligible role diversity and excludes open circuits", () => {
  assert.deepEqual(assessedMenu(signals, { ...config, maxCandidates: 2 }), ["cheap", "strong"]);
  assert.deepEqual(assessedMenu([signals[0], { ...signals[1], candidate: { ...signals[1].candidate, circuitBreakerState: "OPEN" } }], config), ["cheap"]);
});

test("unknown catalog prices are not reported as free or known", async () => {
  const profiles = new Map<string, import("../../../open-sse/services/combo/candidateCost.ts").TokenPricing>();
  const costs = await resolvePoolCosts([{provider:"p",model:"cheap"},{provider:"p",model:"unknown"}], async (_p,m) => m==="cheap"?{input:1,output:4,cached:0.2}:null, profiles);
  assert.equal(profiles.has("p/unknown"), false);
  assert.equal(profiles.has("p/cheap"), true);
  assert.equal(costs.get("p/unknown"), costs.get("p/cheap"));
  assert.equal(estimateCatalogRequestCost(profiles.get("p/unknown"),1000,100), undefined);
  assert.equal(estimateCatalogRequestCost(profiles.get("p/cheap"), 1000, 100), 0.0014);
});

test("negative verified quality cannot be overwritten by optimistic model adequacy", () => {
  const result = composeJevDecision(answer(), menu, config, [
    { ...signals[0], semantic: 0.1, semanticConfidence: 0.9 }, signals[1],
  ], weights("costInv"), "routine");
  assert.ok(result.ok);
  if (result.ok) assert.equal(result.composite?.selected, "strong");
});
test("invalid numeric price shapes are not treated as zero", async () => {
  for (const input of [[], {}, " ", true, null]) {
    const profiles = new Map();
    await resolvePoolCosts([{ provider: "p", model: "m" }], async () => ({ input, output: 1 }), profiles);
    assert.equal(profiles.size, 0);
  }
});

test("malformed assessment shapes abstain without throwing", () => {
  for (const assessment of [
    { intent: "routine" },
    { intent: "routine", risk: undefined, complexity: { score: 0, confidence: 1 }, advanced: 0, models: {} },
    { intent: "routine", risk: { score: 0, confidence: 1 }, complexity: { score: 0, confidence: 1 }, advanced: 0, models: null },
    { intent: "routine", risk: { score: 0, confidence: 1 }, complexity: { score: 0, confidence: 1 }, advanced: 0, models: { cheap: null } },
  ]) {
    const result = composeJevDecision(
      { ...answer(), assessment: assessment as never },
      menu,
      config,
      signals,
      weights("quality"),
      "routine"
    );
    assert.ok(result.ok);
    if (result.ok) {
      assert.equal(result.composite?.selected, undefined);
      assert.equal(decisionRejectionReason(result, menu, 0.5, config), null);
    }
  }
});

test("prototype-like model ids stay own data keys and cannot pollute prototypes", () => {
  const ids = ["__proto__", "constructor"];
  const criteria = Object.fromEntries(ids.map((id) => [id, `Model ${id}`]));
  const questions = buildJevQuestions(criteria, "implementation");
  const intentCriteria = questions.intent.type === "choice" ? Object.keys(questions.intent.criteria) : [];
  const evidence = {
    answers: {
      intent: { type: "choice", choice: "implementation", confidence: 1, probabilities: Object.fromEntries(intentCriteria.map((id) => [id, id === "implementation" ? 1 : 0])) },
      complexity: score(0),
      risk: score(0),
      advanced: { type: "noul", noul: 0.1 },
      adequacy_0: { type: "noul", noul: 0.9 },
      fit_0: score(3),
      adequacy_1: { type: "noul", noul: 0.9 },
      fit_1: score(3),
    },
  };
  const parsed = parseJevAssessment(evidence, ids);
  assert.ok(parsed);
  if (!parsed) return;
  assert.equal(Object.hasOwn(parsed.models, "__proto__"), true);
  assert.equal(Object.hasOwn(parsed.models, "constructor"), true);
  assert.equal(Object.getPrototypeOf(parsed.models), Object.prototype);
  assert.equal(({} as Record<string, unknown>).noul, undefined);
  assert.equal(({} as Record<string, unknown>).adequacy, undefined);
});
