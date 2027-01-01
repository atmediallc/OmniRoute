import assert from "node:assert/strict";
import { after, test } from "node:test";
import { resolveAutoStrategyOrder } from "../../../open-sse/services/combo/resolveAutoStrategy.ts";
import { _unregisterExecutionCandidates } from "../../../open-sse/services/combo/autoStrategy.ts";
import { resolveComboTargets } from "../../../open-sse/services/combo/comboStructure.ts";
import { DecisionStrategyImpl } from "../../../open-sse/services/autoCombo/decisionStrategy.ts";
import { getStrategy, registerStrategy } from "../../../open-sse/services/autoCombo/routerStrategy.ts";
import { runWithDecisionPolicy, restrictDecisionDispatchModels, isDecisionDispatchAllowed } from "../../../open-sse/services/decision/modelPolicy.ts";
import type { AutoProviderCandidate, ComboLike, ResolvedComboTarget } from "../../../open-sse/services/combo/types.ts";
import type { DecisionChoiceResult } from "../../../open-sse/services/decision/types.ts";
import { parseModel } from "../../../open-sse/services/model.ts";
import { resetDbInstance } from "../../../src/lib/db/core.ts";

after(() => resetDbInstance());

const log = { info() {}, warn() {}, debug() {} };
const ordinary = "gpt-4o-mini";
const protectedModel = "gpt-4o";

function step(id: string, model: string, connectionId: string) {
  return { id, kind: "model", providerId: "openai", model, connectionId };
}
function fixture(extra: Record<string, unknown> = {}) {
  const child: ComboLike = { name: "jev-child", models: [step("same-id", protectedModel, "b")] };
  const combo: ComboLike = {
    name: "jev-matrix", strategy: "auto",
    models: [step("same-id", ordinary, "a"), { id: "nested", kind: "combo-ref", comboName: child.name }],
    config: { routerStrategy: "decision", candidatePool: ["stale-provider"],
      decision: { decider: "systemone", decisionOnlyModels: [protectedModel] }, ...extra },
  };
  const targets = resolveComboTargets(combo, [child, combo], 8, {});
  assert.equal(targets.length, 2);
  return { combo, targets };
}
function candidate(target: ResolvedComboTarget, overrides: Partial<AutoProviderCandidate> = {}): AutoProviderCandidate {
  return {
    stepId: target.stepId, executionKey: target.executionKey, modelStr: target.modelStr,
    model: parseModel(target.modelStr).model || target.modelStr, provider: target.provider,
    connectionId: target.connectionId ?? undefined, resolvedTarget: target,
    quotaRemaining: 100, quotaTotal: 100, quotaObserved: true, priceKnown: true,
    circuitBreakerState: "CLOSED", costPer1MTokens: 10,
    p95LatencyMs: 100, latencyStdDev: 10, errorRate: 0, ...overrides,
  };
}
async function route(
  combo: ComboLike, targets: ResolvedComboTarget[], candidates: AutoProviderCandidate[],
  answer: DecisionChoiceResult, allowed = ["a", "b"]
) {
  const original = getStrategy("decision");
  const menus: string[][] = [];
  registerStrategy("decision", new DecisionStrategyImpl({
    fallback: getStrategy("rules"), isEnabled: () => true,
    createDecider: () => async ({ options }) => {
      menus.push(Object.keys(options));
      return answer;
    },
  }));
  try {
    return await runWithDecisionPolicy(new Set([protectedModel]), async () => {
      const result = await resolveAutoStrategyOrder({
        combo, orderedTargets: targets, settings: null, config: {},
        resilienceSettings: { quotaPreflight: { enabled: false } } as never,
        log, body: { messages: [{ role: "user", content: "Review the code" }] },
        apiKeyAllowedConnections: allowed,
        buildAutoCandidates: async () => candidates,
      });
      if ("earlyResponse" in result) return { status: result.earlyResponse.status, menus, order: [], allowedProtected: false };
      try {
        restrictDecisionDispatchModels(result.orderedTargets.map(t => t.modelStr));
        return { status: 200, menus, order: result.orderedTargets, allowedProtected: isDecisionDispatchAllowed("openai/" + protectedModel) };
      } finally { _unregisterExecutionCandidates([result.candidateToken]); }
    }, true);
  } finally { registerStrategy("decision", original); }
}
const choice = (model: string): DecisionChoiceResult => ({
  ok: true, choice: model, confidence: 0.4, probabilities: { [model]: 0.4 }, latencyMs: 1,
});
test("native resolver keeps nested Steps, chosen account and policy, ignoring stale providers", async () => {
  const { combo, targets } = fixture({ accountPreferences: { a: "preferred" } });
  const result = await route(combo, targets, targets.map(t => candidate(t)), choice(protectedModel));
  assert.equal(result.status, 200);
  assert.deepEqual(result.menus, [[ordinary, protectedModel]]);
  assert.equal(result.order[0].connectionId, "b");
  assert.deepEqual(result.order[0].allowedConnectionIds, ["b"]);
  assert.equal(result.allowedProtected, true);
});
test("native timeout falls back only to ordinary eligible Steps", async () => {
  const { combo, targets } = fixture();
  const result = await route(combo, targets, targets.map(t => candidate(t)), { ok: false, reason: "timeout" });
  assert.equal(result.status, 200);
  assert.equal(result.menus.length, 1);
  assert.deepEqual(result.order.map(t => t.connectionId), ["a"]);
  assert.equal(result.allowedProtected, false);
});
test("native resolver refuses unrelated expanded model with a colliding Step ID", async () => {
  const { combo, targets } = fixture();
  const forged = { ...targets[0], modelStr: "openai/gpt-4.1", executionKey: targets[0].executionKey + "@a" };
  const result = await route(combo, targets, [...targets.map(t => candidate(t)), candidate(forged)], choice(protectedModel));
  assert.equal(result.status, 200);
  assert.deepEqual(result.menus, [[ordinary, protectedModel]]);
  assert.equal(result.order.some(t => t.modelStr.includes("gpt-4.1")), false);
});
test("open or excluded cheap route cannot starve the budget pool", async () => {
  const { combo, targets } = fixture({ budgetCap: 0.0000000001, budgetFallback: "cheapest" });
  const candidates = targets.map(t => candidate(t, t.connectionId === "a" ? {
    circuitBreakerState: "OPEN", costPer1MTokens: 0,
  } : { costPer1MTokens: 10 }));
  const result = await route(combo, targets, candidates, choice(protectedModel));
  assert.equal(result.status, 200);
  assert.deepEqual(result.menus, [[protectedModel]]);
  assert.deepEqual(result.order.map(t => t.connectionId), ["b"]);
});
test("strict estimated budget refuses a pool with no known tariffs without asking JEV", async () => {
  const { combo, targets } = fixture({ budgetCap: 1, budgetFallback: "strict" });
  const result = await route(combo, targets, targets.map(t => candidate(t, { priceKnown: false })), choice(protectedModel));
  assert.equal(result.status, 402);
  assert.deepEqual(result.menus, []);
});
test("the request account allowlist cannot be widened by a preferred or protected model", async () => {
  const { combo, targets } = fixture();
  const result = await route(combo, targets, targets.map(t => candidate(t)), choice(protectedModel), ["a"]);
  assert.equal(result.status, 200);
  assert.deepEqual(result.menus, []);
  assert.deepEqual(result.order.map(t => t.connectionId), ["a"]);
  assert.equal(result.allowedProtected, false);
});
