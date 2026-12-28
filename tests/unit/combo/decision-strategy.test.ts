/**
 * Decision routing, step 7: the `decision` auto-router strategy. The decider picks a model,
 * which narrows the pool; `rules` then picks the connection. Every failure falls back to
 * `rules` with the reason in the log. COMBO_DECISION_ROUTER_ENABLED (default off) gates
 * every decider: off = no credential read, no fetch, `fallback (disabled)`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { DecisionStrategyImpl } from "../../../open-sse/services/autoCombo/decisionStrategy.ts";
import {
  getStrategy,
  listStrategies,
  selectWithStrategyAsync,
} from "../../../open-sse/services/autoCombo/routerStrategy.ts";
import { normalizeScoringWeights, type ProviderCandidate } from "../../../open-sse/services/autoCombo/scoring.ts";
import { resolveDecisionRoutingConfig } from "../../../open-sse/services/decision/schema.ts";
import { buildDecisionRoutingContext } from "../../../open-sse/services/decision/factory.ts";
import { runInDecisionScope } from "../../../open-sse/services/decision/scope.ts";
import { DECISION_API_KEY_ENV } from "../../../open-sse/services/decision/credentials.ts";
import type { Decider, DecisionChoiceRequest } from "../../../open-sse/services/decision/types.ts";
import { AUTO_ROUTING_STRATEGY_VALUES } from "../../../src/shared/constants/routingStrategies.ts";
import { resetQualityTracker, setSemanticQuality } from "../../../open-sse/services/routing/quality.ts";

const FLAG = "COMBO_DECISION_ROUTER_ENABLED";

const pool = [
  {
    provider: "p",
    model: "cheap",
    connectionId: "a1",
    circuitBreakerState: "CLOSED",
    costPer1MTokens: 1,
  },
  {
    provider: "q",
    model: "capable",
    connectionId: "b1",
    circuitBreakerState: "CLOSED",
    costPer1MTokens: 9,
  },
  {
    provider: "r",
    model: "capable",
    connectionId: "b2",
    circuitBreakerState: "CLOSED",
    costPer1MTokens: 9,
  },
] as ProviderCandidate[];

const fallbackPools: ProviderCandidate[][] = [];
const rules = {
  name: "rules",
  description: "fallback",
  select: (items: ProviderCandidate[]) => {
    fallbackPools.push(items);
    const last = items[items.length - 1];
    return {
      provider: last.provider,
      model: last.model,
      connectionId: last.connectionId,
      strategy: "rules",
      reason: "rules picked",
      candidatesConsidered: items.length,
      finalScore: 1,
    };
  },
};

function context(config: unknown, body: unknown = { messages: [{ role: "user", content: "hi" }] }) {
  return {
    taskType: "general",
    decision: {
      config: resolveDecisionRoutingConfig(config),
      body: body as Record<string, unknown>,
      apiKeyAllowedConnections: null,
    },
  };
}

function spyDecider(result: Awaited<ReturnType<Decider>>) {
  const requests: DecisionChoiceRequest[] = [];
  let created = 0;
  const createDecider = () => {
    created += 1;
    return (async (request: DecisionChoiceRequest) => {
      requests.push(request);
      return result;
    }) as Decider;
  };
  return { requests, createDecider, created: () => created };
}

const picked = (choice: string, confidence = 0.9) =>
  ({
    ok: true,
    choice,
    confidence,
    probabilities: { [choice]: confidence },
    latencyMs: 3,
  }) as const;

test("`decision` is a registered async auto-router strategy and an allowed value", () => {
  assert.ok(AUTO_ROUTING_STRATEGY_VALUES.includes("decision" as never));
  assert.equal(typeof getStrategy("decision").selectAsync, "function");
  assert.ok(listStrategies().some((s) => s.name === "decision"));
});

test("flag off: no decider is built (no credential read, no fetch) and the log says disabled", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => false,
    createDecider: spy.createDecider,
  });
  const result = await strategy.selectAsync(pool, context({ decider: "systemone" }));
  assert.equal(spy.created(), 0);
  assert.match(result.reason, /^decision: fallback \(disabled\); rules picked$/);
});

test("flag off on the registered strategy: zero fetch even with a key in the environment", async () => {
  const previousFlag = process.env[FLAG];
  const previousKey = process.env[DECISION_API_KEY_ENV];
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    return Response.json({});
  }) as typeof fetch;
  delete process.env[FLAG];
  process.env[DECISION_API_KEY_ENV] = "sk-should-never-be-used";
  try {
    for (const config of [
      { decider: "systemone" },
      { decider: "http", baseUrl: "https://decider.invalid", model: "m" },
    ]) {
      const result = await selectWithStrategyAsync(pool, context(config), "decision");
      assert.match(result.reason, /fallback \(disabled\)/);
    }
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousFlag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = previousFlag;
    if (previousKey === undefined) delete process.env[DECISION_API_KEY_ENV];
    else process.env[DECISION_API_KEY_ENV] = previousKey;
  }
});

test("a choice narrows the pool to that model and rules picks the connection", async () => {
  fallbackPools.length = 0;
  const spy = spyDecider(picked("capable", 0.82));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const result = await strategy.selectAsync(
    pool,
    context({ decider: "http", baseUrl: "https://d.invalid", model: "m" })
  );
  assert.deepEqual(Object.keys(spy.requests[0].options), ["cheap", "capable"]);
  assert.equal(spy.requests[0].state, "hi");
  assert.deepEqual(
    fallbackPools[0].map((c) => c.connectionId),
    ["b1", "b2"]
  );
  assert.equal(result.model, "capable");
  assert.equal(result.connectionId, "b2");
  assert.equal(result.strategy, "decision");
  assert.equal(result.candidatesConsidered, 3);
  assert.equal(
    result.reason,
    "decision(http): selected capable from 2; confidence 0.82 (rules picked)"
  );
});

test("missing or invalid config (a plain-text apiKey included) is not_configured", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const none = await strategy.selectAsync(pool, { taskType: "general" });
  assert.match(none.reason, /fallback \(not_configured\)/);
  const withKey = await strategy.selectAsync(
    pool,
    context({ decider: "http", baseUrl: "https://d.invalid", model: "m", apiKey: "sk-x" })
  );
  assert.match(withKey.reason, /fallback \(not_configured\)/);
  assert.doesNotMatch(withKey.reason, /sk-x|d\.invalid/);
  assert.equal(spy.created(), 0);
});

test("decider failures, low confidence and out-of-menu answers fall back with the reason", async () => {
  const cases: Array<[Awaited<ReturnType<Decider>>, RegExp, Record<string, unknown>]> = [
    [{ ok: false, reason: "timeout" }, /decision\(systemone\): fallback \(timeout\)/, {}],
    [{ ok: false, reason: "http_error", status: 503 }, /fallback \(http_error\)/, {}],
    [picked("gpt-unlisted"), /fallback \(out_of_menu\)/, {}],
    [picked("capable", 0.4), /fallback \(low_confidence\)/, { minConfidence: 0.6 }],
  ];
  for (const [answer, expected, extra] of cases) {
    const spy = spyDecider(answer);
    const strategy = new DecisionStrategyImpl({
      fallback: rules,
      isEnabled: () => true,
      createDecider: spy.createDecider,
    });
    const result = await strategy.selectAsync(pool, context({ decider: "systemone", ...extra }));
    assert.match(result.reason, expected);
    assert.equal(result.reason.endsWith("; rules picked"), true);
  }
});

test("a one-model pool, a request without user text, or a nested decision never asks", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const single = await strategy.selectAsync([pool[1], pool[2]], context({ decider: "systemone" }));
  assert.match(single.reason, /fallback \(single_option\)/);
  const silent = await strategy.selectAsync(
    pool,
    context({ decider: "systemone" }, { messages: [{ role: "system", content: "s" }] })
  );
  assert.match(silent.reason, /fallback \(no_user_text\)/);
  const nested = await runInDecisionScope(() =>
    strategy.selectAsync(pool, context({ decider: "systemone" }))
  );
  assert.match(nested.reason, /fallback \(recursion\)/);
  assert.equal(spy.requests.length, 0);
});

const taskScope = { apiKeyId: "key-a", conversationId: "conv-a", comboId: "combo-a" };
const firstTaskBody = { messages: [{ role: "user", content: "implement the cache" }] };
const continuedTaskBody = {
  messages: [
    ...firstTaskBody.messages,
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash" }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "SECRET" }] },
  ],
};

function scopedTaskContext(
  body: unknown,
  scope = taskScope,
  config: unknown = { decider: "systemone" }
) {
  const base = context(config, body);
  return { ...base, decision: { ...base.decision, taskScope: scope } };
}

test("agentic tool continuations reuse the semantic choice but a new human task asks again", async () => {
  const requests: DecisionChoiceRequest[] = [];
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: () => async (request) => {
      requests.push(request);
      return picked(request.state === "implement the cache" ? "capable" : "cheap");
    },
  });
  const first = await strategy.selectAsync(pool, scopedTaskContext(firstTaskBody));
  assert.equal(first.model, "capable");
  for (let i = 0; i < 2; i += 1) {
    const result = await strategy.selectAsync(pool, scopedTaskContext(continuedTaskBody));
    assert.equal(result.model, "capable");
    assert.equal(result.connectionId, "b2");
    assert.match(result.reason, /task decision reused/);
  }
  assert.equal(requests.length, 1);

  const next = await strategy.selectAsync(
    pool,
    scopedTaskContext({
      messages: [...continuedTaskBody.messages, { role: "user", content: "write a commit message" }],
    })
  );
  assert.equal(next.model, "cheap");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].state, "write a commit message");
  assert.doesNotMatch(JSON.stringify(requests), /SECRET/);
  // Even identical human text in a fresh user turn is a new decision.
  await strategy.selectAsync(pool, scopedTaskContext(firstTaskBody));
  assert.equal(requests.length, 3);
});

test("cold agentic continuations still classify the human task without transmitting tool output", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const result = await strategy.selectAsync(pool, scopedTaskContext(continuedTaskBody));
  assert.equal(result.model, "capable");
  assert.equal(spy.requests[0].state, "implement the cache");
  assert.doesNotMatch(JSON.stringify(spy.requests[0]), /SECRET/);
});

test("task decisions are isolated by caller, conversation, combo, configuration and eligibility", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  await strategy.selectAsync(pool, scopedTaskContext(firstTaskBody));
  for (const scope of [
    { ...taskScope, apiKeyId: "key-b" },
    { ...taskScope, conversationId: "conv-b" },
    { ...taskScope, comboId: "combo-b" },
  ]) {
    const result = await strategy.selectAsync(pool, scopedTaskContext(continuedTaskBody, scope));
    assert.doesNotMatch(result.reason, /task decision reused/);
  }
  const changedConfig = await strategy.selectAsync(
    pool,
    scopedTaskContext(continuedTaskBody, taskScope, {
      decider: "systemone",
      descriptions: { capable: "changed description" },
    })
  );
  assert.doesNotMatch(changedConfig.reason, /task decision reused/);
  const changedPool = await strategy.selectAsync(pool.slice(0, 2), scopedTaskContext(continuedTaskBody));
  assert.equal(changedPool.connectionId, "b1");
  assert.doesNotMatch(changedPool.reason, /task decision reused/);
  assert.equal(spy.requests.length, 6);

  const otherPool = [pool[0], { ...pool[1], model: "other" }];
  const unavailable = await strategy.selectAsync(otherPool, scopedTaskContext(continuedTaskBody));
  assert.equal(unavailable.model, "other");
  assert.match(unavailable.reason, /fallback \(out_of_menu\)/);
});

test("unscoped requests and rejected decisions never populate a reusable task choice", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  for (let i = 0; i < 2; i += 1) {
    const result = await strategy.selectAsync(
      pool,
      context({ decider: "systemone" }, continuedTaskBody)
    );
    assert.doesNotMatch(result.reason, /task decision reused/);
  }
  assert.equal(spy.requests.length, 2);

  const rejected = spyDecider(picked("capable", 0.2));
  const weakStrategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: rejected.createDecider,
  });
  const config = { decider: "systemone", minConfidence: 0.65 };
  for (const body of [firstTaskBody, continuedTaskBody]) {
    const result = await weakStrategy.selectAsync(pool, scopedTaskContext(body, taskScope, config));
    assert.match(result.reason, /fallback \(low_confidence\)/);
  }
  assert.equal(rejected.requests.length, 2);
});

test("the sync select path never calls out", () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const result = strategy.select(pool, context({ decider: "systemone" }));
  assert.match(result.reason, /fallback \(sync_caller\)/);
  assert.equal(spy.created(), 0);
});

test("operator descriptions reach the decider; the user text is the only request content", async () => {
  const spy = spyDecider(picked("cheap"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  await strategy.selectAsync(
    pool,
    context(
      { decider: "systemone", descriptions: { cheap: "Fast drafts" } },
      {
        system: "SECRET SYSTEM",
        tools: [{ name: "x" }],
        messages: [{ role: "user", content: "plan a trip" }],
      }
    )
  );
  assert.equal(spy.requests[0].options.cheap, "Fast drafts");
  assert.equal(spy.requests[0].state, "plan a trip");
  assert.doesNotMatch(JSON.stringify(spy.requests[0]), /SECRET/);
});

test("the routing context carries the allowlist and request seams, and is absent without config", () => {
  const signal = new AbortController().signal;
  const body = { messages: [] };
  assert.equal(buildDecisionRoutingContext(undefined, { signal }, body, ["a"]), undefined);
  const config = resolveDecisionRoutingConfig({ decider: "systemone", connectionId: "conn-a" });
  const built = buildDecisionRoutingContext(config, { signal, allCombos: [] }, body, ["conn-a"]);
  assert.deepEqual(built?.apiKeyAllowedConnections, ["conn-a"]);
  assert.equal(built?.signal, signal);
  assert.equal(built?.body, body);
  assert.equal(built?.config, config);
});

test("low-confidence ambiguity uses Rules among plausible models, not an unrelated cheap model", async () => {
  const three = [...pool, { ...pool[0], model: "other", connectionId: "c1" }];
  const spy = spyDecider({ ok: true, choice: "capable", confidence: 0.42,
    probabilities: { capable: 0.52, cheap: 0.01, other: 0.47 }, latencyMs: 3 });
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  const result = await strategy.selectAsync(three, context({ decider: "systemone", minConfidence: 0.65 }));
  assert.match(result.reason, /fallback \(low_confidence\)/);
  assert.match(result.reason, /confidence=0.42; minimum=0.65; shortlist=2\/3/);
  assert.deepEqual([...new Set(fallbackPools.at(-1)?.map((item) => item.model))], ["capable", "other"]);
});


test("task recovery preserves a successful alternative temporarily after two failures", async (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const initial = await strategy.selectAsync(pool, scopedTaskContext(firstTaskBody));
  assert.ok(initial.recordTaskRecovery);
  assert.equal(initial.recordTaskRecovery({ provider: "p", model: "cheap" }, 1), false);
  assert.equal(initial.recordTaskRecovery({ provider: "x", model: "not-in-menu" }, 2), false);
  assert.equal(initial.recordTaskRecovery({ provider: "p", model: "cheap" }, 2), true);
  const continued = await strategy.selectAsync(pool, scopedTaskContext(continuedTaskBody));
  assert.equal(continued.model, "cheap");
  assert.match(continued.reason, /task recovery affinity p\/cheap/);
  assert.equal(continued.recordTaskRecovery, undefined);
  assert.equal(spy.requests.length, 1);
  now += 120_001;
  const expired = await strategy.selectAsync(pool, scopedTaskContext(continuedTaskBody));
  assert.equal(expired.model, "capable");
  assert.equal(spy.requests.length, 1);
});

test("recovery feedback cannot cross task or caller boundaries or overwrite a fresh choice", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const first = await strategy.selectAsync(pool, scopedTaskContext(firstTaskBody));
  const fresh = await strategy.selectAsync(pool, scopedTaskContext(firstTaskBody));
  assert.equal(first.recordTaskRecovery?.({ provider: "p", model: "cheap" }, 2), false);
  assert.equal(fresh.recordTaskRecovery?.({ provider: "p", model: "cheap" }, 2), true);
  const isolated = await strategy.selectAsync(pool, scopedTaskContext(continuedTaskBody, {
    ...taskScope, apiKeyId: "another-key",
  }));
  assert.equal(isolated.model, "capable");
  const changed = await strategy.selectAsync(pool.slice(1), scopedTaskContext(continuedTaskBody));
  assert.equal(changed.model, "capable");
  const next = await strategy.selectAsync(pool, scopedTaskContext({
    messages: [...continuedTaskBody.messages, { role: "user", content: "new task" }],
  }));
  assert.equal(next.model, "capable");
  const unscoped = await strategy.selectAsync(pool, context({ decider: "systemone" }, firstTaskBody));
  assert.equal(unscoped.recordTaskRecovery, undefined);
});

test("opt-in semantic ranking survives task reuse and keeps the accepted decision", async () => {
  const spy = spyDecider({
    ok: true,
    choice: "capable",
    confidence: 0.8,
    probabilities: { capable: 0.8, cheap: 0.2 },
    latencyMs: 2,
  });
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const config = { decider: "systemone", semanticFailover: true, preserveDecisionOrder: true };
  for (const body of [firstTaskBody, continuedTaskBody]) {
    const result = await strategy.selectAsync(pool, scopedTaskContext(body, taskScope, config));
    assert.equal(result.model, "capable");
    assert.equal(result.preserveDecisionOrder, true);
    assert.deepEqual(result.ranking?.map((item) => item.model), ["capable", "capable", "cheap"]);
  }
  assert.equal(spy.requests.length, 1);
});

test("task cache can be disabled per combo; incomplete probabilities keep the normal fallback", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const config = { decider: "systemone", semanticFailover: true, taskCacheMinutes: 0 };
  for (const body of [firstTaskBody, continuedTaskBody]) {
    const result = await strategy.selectAsync(pool, scopedTaskContext(body, taskScope, config));
    assert.equal(result.ranking, undefined);
    assert.equal(result.recordTaskRecovery, undefined);
  }
  assert.equal(spy.requests.length, 2);
});

test("a rejected fresh decision invalidates the old accepted task entry", async () => {
  const responses = [picked("capable"), picked("capable", 0.1), picked("cheap")];
  let calls = 0;
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: () => async () => responses[calls++],
  });
  const config = { decider: "systemone", minConfidence: 0.65 };
  await strategy.selectAsync(pool, scopedTaskContext(firstTaskBody, taskScope, config));
  const rejected = await strategy.selectAsync(pool, scopedTaskContext(firstTaskBody, taskScope, config));
  assert.match(rejected.reason, /low_confidence/);
  const continued = await strategy.selectAsync(pool, scopedTaskContext(continuedTaskBody, taskScope, config));
  assert.equal(continued.model, "cheap");
  assert.equal(calls, 3);
});


test("decision-only models cannot be selected by Rules on disabled or rejected decisions", async () => {
  const config = { decider: "systemone", minConfidence: 0.65, decisionOnlyModels: ["capable"] };
  for (const [enabled, confidence] of [[false, 0.9], [true, 0.2]] as const) {
    const spy = spyDecider(picked("capable", confidence));
    const strategy = new DecisionStrategyImpl({
      fallback: rules,
      isEnabled: () => enabled,
      createDecider: spy.createDecider,
    });
    const result = await strategy.selectAsync(pool, context(config));
    assert.equal(result.model, "cheap");
    assert.equal(result.acceptedDecisionModel, undefined);
  }
});

test("an accepted decision can select a protected model, but task recovery cannot promote one", async () => {
  const config = { decider: "systemone", decisionOnlyModels: ["capable"] };
  const accepted = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spyDecider(picked("capable")).createDecider,
  });
  const result = await accepted.selectAsync(pool, scopedTaskContext(firstTaskBody, taskScope, config));
  assert.equal(result.model, "capable");
  assert.equal(result.acceptedDecisionModel, "capable");

  const ordinary = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spyDecider(picked("cheap")).createDecider,
  });
  const first = await ordinary.selectAsync(pool, scopedTaskContext(firstTaskBody, taskScope, config));
  assert.ok(first.recordTaskRecovery);
  assert.equal(first.recordTaskRecovery({ provider: "q", model: "capable" }, 2), false);
});

test("a decision-only pool fails closed when the decider is disabled", async () => {
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => false,
    createDecider: spyDecider(picked("capable")).createDecider,
  });
  await assert.rejects(
    strategy.selectAsync(pool, context({ decider: "systemone", decisionOnlyModels: ["cheap", "capable"] })),
    /decision-only/i
  );
});


test("concurrent scoped external decisions coalesce, but independent tasks do not", async () => {
  let calls = 0;
  let release: () => void = () => {};
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: () => async () => { calls++; await barrier; return picked("capable"); },
  });
  const a = strategy.selectAsync(pool, scopedTaskContext(firstTaskBody));
  const b = strategy.selectAsync(pool, scopedTaskContext(continuedTaskBody));
  const c = strategy.selectAsync(pool, scopedTaskContext(firstTaskBody, { ...taskScope, apiKeyId: "other" }));
  await Promise.resolve();
  release();
  const results = await Promise.all([a, b, c]);
  assert.equal(calls, 2);
  assert.ok(results.every((result) => result.model === "capable"));
  assert.match(results[1].reason, /coalesced/);
});

test("a retained message ID survives compaction; a new human turn still reclassifies", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  const human = { id: "turn-1", role: "user", content: "implement the cache" };
  await strategy.selectAsync(pool, scopedTaskContext({ messages: [{ role: "user", content: "old" }, human] }));
  const continued = await strategy.selectAsync(pool, scopedTaskContext({ messages: [human, { role: "tool", content: "result" }] }));
  assert.match(continued.reason, /task decision reused/);
  await strategy.selectAsync(pool, scopedTaskContext({ messages: [{ ...human, id: "turn-2" }] }));
  assert.equal(spy.requests.length, 2);
});


test("a sibling account change keeps a semantic decision but selects a current account", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  await strategy.selectAsync(pool, scopedTaskContext(firstTaskBody));
  const changedAccounts = pool.map((candidate) => ({ ...candidate, connectionId: candidate.connectionId + "-new" }));
  const result = await strategy.selectAsync(changedAccounts, scopedTaskContext(continuedTaskBody));
  assert.equal(result.connectionId, "b2-new");
  assert.match(result.reason, /task decision reused/);
  assert.equal(spy.requests.length, 1);
});

test("a late older classification cannot overwrite a newer generation", async () => {
  const pending: Array<(value: Awaited<ReturnType<Decider>>) => void> = [];
  const strategy = new DecisionStrategyImpl({
    fallback: rules, isEnabled: () => true,
    createDecider: () => async () => new Promise((resolve) => pending.push(resolve)),
  });
  const config = { decider: "systemone", contextAware: true };
  const contextA = { ...scopedTaskContext(firstTaskBody, taskScope, config), estimatedInputTokens: 1000 };
  const contextB = { ...scopedTaskContext(firstTaskBody, taskScope, config), estimatedInputTokens: 2000 };
  const first = strategy.selectAsync(pool, contextA);
  const second = strategy.selectAsync(pool, contextB);
  await Promise.resolve();
  assert.equal(pending.length, 2);
  pending[1](picked("cheap"));
  await second;
  pending[0](picked("capable"));
  await first;
  const result = await strategy.selectAsync(pool, scopedTaskContext(continuedTaskBody, taskScope, config));
  assert.equal(result.model, "cheap");
  assert.match(result.reason, /task decision reused/);
});


test("decision menu cap excludes extra model IDs from Jev but not ordinary Rules fallback", async () => {
  const expanded = [...pool, { ...pool[0], model: "extra", connectionId: "extra-1" }];
  const spy = spyDecider(picked("extra"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const result = await strategy.selectAsync(
    expanded,
    context({ decider: "systemone", maxCandidates: 2 })
  );
  assert.deepEqual(Object.keys(spy.requests[0].options), ["cheap", "capable"]);
  assert.match(result.reason, /fallback \(out_of_menu\)/);
  assert.equal(result.acceptedDecisionModel, undefined);
  assert.equal(result.model, "extra");
});


test("phase-aware cache reuses a phase but reevaluates when the agent switches operations", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  const messages: unknown[] = [{ role: "user", content: "Design architecture and implement" }];
  const makeContext = () => {
    const ctx = context({ decider: "systemone", phaseAware: true, taskCacheMinutes: 5 }, { messages });
    return { ...ctx, decision: { ...ctx.decision, taskScope: { apiKeyId: "key", conversationId: "session", comboId: "combo" } } };
  };
  const append = (name: string) => messages.push(
    { role: "assistant", content: [{ type: "tool_use", name, input: {} }] },
    { role: "user", content: [{ type: "tool_result", content: "private" }] },
  );
  await strategy.selectAsync(pool, makeContext());
  append("Read");
  await strategy.selectAsync(pool, makeContext());
  assert.equal(spy.requests.length, 1);
  append("Edit");
  await strategy.selectAsync(pool, makeContext());
  assert.equal(spy.requests.length, 2);
  append("Write");
  await strategy.selectAsync(pool, makeContext());
  assert.equal(spy.requests.length, 2);
  append("Test");
  await strategy.selectAsync(pool, makeContext());
  assert.equal(spy.requests.length, 3);
  append("Edit");
  await strategy.selectAsync(pool, makeContext());
  assert.equal(spy.requests.length, 4);
  assert.match(spy.requests[2].instructions ?? "", /phase: testing/);
});

test("economy fallback is explicit and never selects a decision-only model", async () => {
  const spy = spyDecider(picked("capable", 0.2));
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  const settings = { decider: "systemone", economyModel: "cheap", minConfidence: 0.5 };
  const fallback = await strategy.selectAsync(pool, context(settings));
  assert.equal(fallback.model, "cheap");
  assert.equal(fallback.preserveDecisionOrder, true);
  const protectedFallback = await strategy.selectAsync(pool, context({ ...settings, decisionOnlyModels: ["cheap"] }));
  assert.equal(protectedFallback.model, "capable");
  const closedFallback = await strategy.selectAsync(pool.map((c) => c.model === "cheap" ? { ...c, circuitBreakerState: "OPEN" as const } : c), context(settings));
  assert.equal(closedFallback.model, "capable");
});

test("adaptive fallback respects protected strategic model even on elevated risk", async () => {
  const spy = spyDecider({ ok: false, reason: "timeout" });
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  const ctx = { ...context({
    decider: "systemone", economyModel: "cheap", strategicModel: "capable", decisionOnlyModels: ["capable"],
  }, { messages: [{ role: "user", content: "Design the architecture" }] }), modePack: "quality-cost-balanced" };
  const result = await strategy.selectAsync(pool, ctx);
  assert.equal(result.model, "cheap");
  assert.match(result.reason, /quality-cost risk=elevated/);
  assert.match(spy.requests[0].instructions ?? "", /Task risk: elevated/);
});

test("shadow comparison keeps Choice instructions and fallback policy unchanged", async () => {
  const expanded = [...pool, { ...pool[0], model: "other", connectionId: "c1" }];
  const spy = spyDecider({
    ok: true,
    choice: "capable",
    confidence: 0.4,
    probabilities: { cheap: 0.01, capable: 0.52, other: 0.47 },
    latencyMs: 1,
  });
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  fallbackPools.length = 0;
  const result = await strategy.selectAsync(
    expanded,
    context({ decider: "systemone", decisionMethod: "shadow", minConfidence: 0.65 })
  );
  assert.doesNotMatch(spy.requests[0].instructions ?? "", /Quality\/cost policy/);
  assert.match(result.reason, /fallback \(low_confidence\)/);
  assert.equal(fallbackPools[0]?.some((item) => item.model === "cheap"), false);
});

test("weighted mode owns execution order without an explicit preserve flag", async () => {
  const spy = spyDecider({
    ok: true,
    choice: "capable",
    confidence: 0.9,
    probabilities: { cheap: 0.2, capable: 0.8 },
    latencyMs: 1,
    assessment: {
      intent: "routine",
      complexity: { score: 0, confidence: 1 },
      risk: { score: 0, confidence: 1 },
      advanced: 0,
      models: {
        cheap: { adequacy: 0.9, fit: { score: 0.9, confidence: 0.9 } },
        capable: { adequacy: 0.99, fit: { score: 1, confidence: 0.9 } },
      },
    },
  });
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const result = await strategy.selectAsync(
    pool,
    context({ decider: "systemone", decisionMethod: "multi", economyModel: "cheap" })
  );
  assert.equal(result.preserveDecisionOrder, true);
  assert.equal(result.acceptedDecisionModel, "capable");
});

test("adaptive task cache invalidates on material semantic evidence changes", async () => {
  resetQualityTracker();
  try {
    const spy = spyDecider(picked("capable"));
    const strategy = new DecisionStrategyImpl({
      fallback: rules,
      isEnabled: () => true,
      createDecider: spy.createDecider,
    });
    const config = { decider: "systemone", taskCacheMinutes: 5, phaseAware: false };
    const adaptiveContext = (body: unknown) => ({
      ...scopedTaskContext(body, taskScope, config),
      modePack: "quality-cost-balanced",
    });
    await strategy.selectAsync(pool, adaptiveContext(firstTaskBody));
    await strategy.selectAsync(pool, adaptiveContext(continuedTaskBody));
    assert.equal(spy.requests.length, 1);
    setSemanticQuality("p", "cheap", 0.9, 0.8);
    const result = await strategy.selectAsync(pool, adaptiveContext(continuedTaskBody));
    assert.equal(spy.requests.length, 2);
    assert.doesNotMatch(result.reason, /task decision reused/);
  } finally {
    resetQualityTracker();
  }
});

test("Jev priority keeps native Choice even when the weighted recommendation differs", async () => {
  const typed = {
    intent: "implementation",
    complexity: { score: 0.1, confidence: 0.9 },
    risk: { score: 0.05, confidence: 0.9 },
    advanced: 0.1,
    models: {
      cheap: { adequacy: 0.95, fit: { score: 0.9, confidence: 0.9 } },
      capable: { adequacy: 0.95, fit: { score: 0.9, confidence: 0.9 } },
    },
  };
  const spy = spyDecider({
    ok: true,
    choice: "capable",
    confidence: 0.8,
    probabilities: { cheap: 0.3, capable: 0.7 },
    latencyMs: 1,
    assessment: typed,
  });
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const weights = normalizeScoringWeights({ costInv: 1 });
  const result = await strategy.selectAsync(pool, {
    ...context({ decider: "systemone", decisionMethod: "multi", economyModel: "cheap" }),
    weights,
  });
  assert.equal(result.model, "capable");
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.equal(result.preserveDecisionOrder, true);
  assert.match(result.reason, /composite=multi; rawChoice="capable"; weighted="cheap"/);
});

test("shadow evaluates the weighted policy but executes the original accepted Choice", async () => {
  const typed = {
    intent: "implementation",
    complexity: { score: 0.1, confidence: 0.9 },
    risk: { score: 0.05, confidence: 0.9 },
    advanced: 0.1,
    models: {
      cheap: { adequacy: 0.95, fit: { score: 0.9, confidence: 0.9 } },
      capable: { adequacy: 0.95, fit: { score: 0.9, confidence: 0.9 } },
    },
  };
  const spy = spyDecider({
    ok: true,
    choice: "capable",
    confidence: 0.8,
    probabilities: { cheap: 0.3, capable: 0.7 },
    latencyMs: 1,
    assessment: typed,
  });
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const result = await strategy.selectAsync(pool, {
    ...context({ decider: "systemone", decisionMethod: "shadow", economyModel: "cheap" }),
    weights: normalizeScoringWeights({ costInv: 1 }),
  });
  assert.equal(result.model, "capable");
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.match(result.reason, /composite=shadow; rawChoice="capable"; weighted="cheap"/);
});

test("Jev confidence 0.98 remains accepted without optional assessment, including protected model", async () => {
  const spy = spyDecider({ ok: true, choice: "capable", confidence: 0.98, probabilities: { cheap: 0.02, capable: 0.98 }, latencyMs: 1 });
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  const config = { decider: "systemone", decisionMethod: "multi", minConfidence: 0.5, economyModel: "cheap", decisionOnlyModels: ["capable"], preserveDecisionOrder: false };
  const result = await strategy.selectAsync(pool, context(config));
  assert.equal(result.model, "capable");
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.equal(result.preserveDecisionOrder, true);
  assert.match(result.reason, /comparison=missing_assessment/);
  assert.doesNotMatch(result.reason, /fallback \(low_confidence\)/);
});
test("actual low confidence does not authorize protected Jev Choice", async () => {
  const spy = spyDecider({ ok: true, choice: "capable", confidence: 0.1, probabilities: { cheap: 0.4, capable: 0.6 }, latencyMs: 1 });
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  const result = await strategy.selectAsync(pool, context({ decider: "systemone", decisionMethod: "multi", minConfidence: 0.5, economyModel: "cheap", decisionOnlyModels: ["capable"] }));
  assert.equal(result.model, "cheap");
  assert.equal(result.acceptedDecisionModel, undefined);
  assert.match(result.reason, /fallback \(low_confidence\)/);
});
