import assert from "node:assert/strict";
import test from "node:test";
import { adaptiveFallbackPool, classifyTaskRisk, estimateObservedCost, adaptiveDecisionHint, type AdaptiveSignals } from "../../../open-sse/services/decision/adaptiveRouting.ts";
import { getModePack } from "../../../open-sse/services/autoCombo/modePacks.ts";
import type { ProviderCandidate } from "../../../open-sse/services/autoCombo/scoring.ts";
import type { RoutingEvent } from "../../../open-sse/services/routing/events.ts";

const candidate = (model: string): ProviderCandidate => ({
  provider: "p", model, connectionId: "private-account", quotaRemaining: 90, quotaTotal: 100,
  circuitBreakerState: "CLOSED", costPer1MTokens: 1, p95LatencyMs: 50, latencyStdDev: 1, errorRate: 0,
});
const config = { decider: "systemone" as const, economyModel: "cheap", strategicModel: "architect", modelRoles: { advanced: "advanced" as const } };
const signals: AdaptiveSignals[] = [
  { candidate: candidate("advanced"), score: 0.81 },
  { candidate: candidate("cheap"), score: 0.78 },
  { candidate: candidate("architect"), score: 0.75 },
];
test("risk-sensitive fallback chooses economy on a routine near tie and strategy on architecture", () => {
  assert.equal(classifyTaskRisk("fix simple typo", "implementation"), "routine");
  assert.equal(classifyTaskRisk("test security-sensitive migration", "testing"), "elevated");
  assert.equal(classifyTaskRisk("fix issue", "implementation"), "unknown");
  assert.equal(adaptiveFallbackPool(signals, config, "routine")[0].model, "cheap");
  assert.equal(adaptiveFallbackPool(signals, config, "elevated", "architecture")[0].model, "architect");
  assert.equal(adaptiveFallbackPool(signals.filter(s => s.candidate.model !== "architect"), config, "elevated", "architecture")[0].model, "advanced");
  assert.equal(adaptiveFallbackPool(signals.filter(s => s.candidate.model === "cheap"), config, "elevated")[0].model, "cheap");
  assert.equal(adaptiveFallbackPool(signals.map(s => s.candidate.model === "cheap" ? { ...s, score: 0.1 } : s), config, "routine")[0].model, "advanced");
});
test("observed cost requires comparable recent positive cost on the same account", () => {
  const now = Date.now();
  const base: RoutingEvent = { requestId: "r", provider: "p", model: "cheap", connectionId: "private-account", apiKeyId: null,
    strategy: "auto", latencyMs: 10, ttftMs: null, itlMs: null, inputTokens: 1000, outputTokens: 10, cost: 0.01, retries: 0,
    fallbackUsed: false, outcome: "success", status: 200, finishReason: "stop", ts: now };
  const events = Array.from({ length: 5 }, () => base);
  assert.deepEqual(estimateObservedCost(candidate("cheap"), 1000, events, now), { usd: 0.01, samples: 5 });
  assert.equal(estimateObservedCost(candidate("cheap"), 1000, events.slice(0,4), now), undefined);
  assert.equal(estimateObservedCost(candidate("cheap"), 1000, events.map(e => ({...e, cost: 0})), now), undefined);
  assert.equal(estimateObservedCost(candidate("cheap"), 1000, events.map(e => ({...e, connectionId: "other"})), now), undefined);
  assert.equal(estimateObservedCost(candidate("cheap"), 100000, events, now), undefined);
});
test("external hints expose no connection identities and honor operator weights", () => {
  const hint = adaptiveDecisionHint(signals, { cheap: "routine" }, "routine", { taskType: "coding", weights: getModePack("quality-cost-balanced") });
  assert.match(hint, /quality 0.35/);
  assert.match(hint, /semantic quality unknown/);
  assert.doesNotMatch(hint, /private-account|architect/);
});

test("fallback helper independently excludes decision-only models and prefers acceptable semantic evidence", () => {
  const protectedConfig = { ...config, decisionOnlyModels: ["architect"] };
  const poor = signals.map(s => s.candidate.model === "advanced" ? { ...s, semantic: 0.1, semanticConfidence: 0.9 } : s);
  assert.equal(adaptiveFallbackPool(poor, protectedConfig, "elevated", "architecture")[0].model, "cheap");
  assert.equal(adaptiveFallbackPool(poor.filter(s => s.candidate.model === "architect"), protectedConfig, "elevated").length, 0);
});
