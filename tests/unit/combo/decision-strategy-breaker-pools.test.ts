import assert from "node:assert/strict";
import { test } from "node:test";

import { DecisionStrategyImpl } from "../../../open-sse/services/autoCombo/decisionStrategy";
import type { ProviderCandidate } from "../../../open-sse/services/autoCombo/scoring";
import { resolveDecisionRoutingConfig } from "../../../open-sse/services/decision/schema";

function candidate(
  model: string,
  circuitBreakerState: ProviderCandidate["circuitBreakerState"]
): ProviderCandidate {
  return {
    provider: "example",
    model,
    circuitBreakerState,
    quotaRemaining: 100,
    quotaTotal: 100,
    costPer1MTokens: 1,
    p95LatencyMs: 100,
    latencyStdDev: 0,
    errorRate: 0,
  };
}

const context = {
  taskType: "general",
  messages: [{ role: "user", content: "summarize" }],
  decision: { config: resolveDecisionRoutingConfig({ decider: "systemone" }) },
};

function fixture() {
  const menus: string[][] = [];
  const pools: string[][] = [];
  const strategy = new DecisionStrategyImpl({
    isEnabled: () => true,
    fallback: {
      name: "rules",
      description: "pick first",
      select(items) {
        pools.push(items.map((item) => item.model));
        return {
          provider: items[0].provider,
          model: items[0].model,
          strategy: "rules",
          reason: "first",
          candidatesConsidered: items.length,
          finalScore: 1,
        };
      },
    },
    createDecider:
      () =>
      async ({ options }) => {
        menus.push(Object.keys(options));
        return {
          ok: true,
          choice: "second",
          confidence: 1,
          probabilities: { second: 1 },
          latencyMs: 1,
          backendModel: "judge",
        };
      },
  });
  return { strategy, menus, pools };
}

test("decision routing rejects an empty pool before asking or selecting", async () => {
  const { strategy, menus, pools } = fixture();
  await assert.rejects(strategy.selectAsync([], context), /No candidates available/);
  assert.deepEqual(menus, []);
  assert.deepEqual(pools, []);
});

test("one half-open candidate among open breakers goes directly to rules", async () => {
  const { strategy, menus, pools } = fixture();
  const result = await strategy.selectAsync(
    [candidate("first", "OPEN"), candidate("second", "HALF_OPEN")],
    context
  );
  assert.deepEqual(menus, []);
  assert.deepEqual(pools, [["second"]]);
  assert.match(result.reason, /single_option/);
});

test("native JEV does not authorize any model when all breakers are open", async () => {
  const { strategy, menus, pools } = fixture();
  await assert.rejects(strategy.selectAsync(
    [candidate("first", "OPEN"), candidate("second", "OPEN")], context
  ), /No candidates available/);
  assert.deepEqual(menus, []);
  assert.deepEqual(pools, []);
});

test("non-native decision keeps upstream all-open pool behavior", async () => {
  const { strategy, menus, pools } = fixture();
  const result = await strategy.selectAsync(
    [candidate("first", "OPEN"), candidate("second", "OPEN")],
    { ...context, decision: { config: resolveDecisionRoutingConfig({ decider: "http", baseUrl: "https://example.invalid" }) } }
  );
  assert.deepEqual(menus, [["first", "second"]]);
  assert.deepEqual(pools, [["second"]]);
  assert.equal(result.candidatesConsidered, 2);
});
