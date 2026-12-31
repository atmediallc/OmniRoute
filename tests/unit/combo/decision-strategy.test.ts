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
import {
  normalizeScoringWeights,
  type ProviderCandidate,
} from "../../../open-sse/services/autoCombo/scoring.ts";
import { resolveDecisionRoutingConfig } from "../../../open-sse/services/decision/schema.ts";
import { buildDecisionRoutingContext } from "../../../open-sse/services/decision/factory.ts";
import { runInDecisionScope } from "../../../open-sse/services/decision/scope.ts";
import { DECISION_API_KEY_ENV } from "../../../open-sse/services/decision/credentials.ts";
import type { Decider, DecisionChoiceRequest } from "../../../open-sse/services/decision/types.ts";
import { AUTO_ROUTING_STRATEGY_VALUES } from "../../../src/shared/constants/routingStrategies.ts";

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

const legacyDecider = { decider: "http", baseUrl: "https://d.invalid", model: "m" };

const picked = (choice: string, confidence = 0.9) =>
  ({
    ok: true,
    choice,
    confidence,
    probabilities: choice === "cheap" ? { cheap: 0.9, capable: 0.1 } : { cheap: 0.1, [choice]: 0.9 },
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
    [{ ok: false, reason: "timeout" }, /decision\(http\): fallback \(timeout\)/, {}],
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
    const result = await strategy.selectAsync(pool, context({ ...legacyDecider, ...extra }));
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
  config: unknown = legacyDecider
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
      messages: [
        ...continuedTaskBody.messages,
        { role: "user", content: "write a commit message" },
      ],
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
      ...legacyDecider,
      descriptions: { capable: "changed description" },
    })
  );
  assert.doesNotMatch(changedConfig.reason, /task decision reused/);
  const changedPool = await strategy.selectAsync(
    pool.slice(0, 2),
    scopedTaskContext(continuedTaskBody)
  );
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
  const config = { ...legacyDecider, minConfidence: 0.65 };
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
  assert.match(spy.requests[0].options.cheap, /^Fast drafts; catalog input\/output rates incomplete/);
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

test("low confidence falls back to ordinary Rules candidates with the reason", async () => {
  const three = [...pool, { ...pool[0], model: "other", connectionId: "c1" }];
  const spy = spyDecider({
    ok: true,
    choice: "capable",
    confidence: 0.42,
    probabilities: { capable: 0.52, cheap: 0.01, other: 0.47 },
    latencyMs: 3,
  });
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const result = await strategy.selectAsync(
    three,
    context({ ...legacyDecider, minConfidence: 0.65 })
  );
  assert.match(result.reason, /fallback \(low_confidence\)/);
  assert.match(result.reason, /confidence=0.42; minimum=0.65/);
  assert.deepEqual(
    [...new Set(fallbackPools.at(-1)?.map((item) => item.model))],
    ["cheap", "capable", "other"]
  );
  assert.equal(result.acceptedDecisionModel, undefined);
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
  const isolated = await strategy.selectAsync(
    pool,
    scopedTaskContext(continuedTaskBody, {
      ...taskScope,
      apiKeyId: "another-key",
    })
  );
  assert.equal(isolated.model, "capable");
  const changed = await strategy.selectAsync(pool.slice(1), scopedTaskContext(continuedTaskBody));
  assert.equal(changed.model, "capable");
  const next = await strategy.selectAsync(
    pool,
    scopedTaskContext({
      messages: [...continuedTaskBody.messages, { role: "user", content: "new task" }],
    })
  );
  assert.equal(next.model, "capable");
  const unscoped = await strategy.selectAsync(
    pool,
    context({ decider: "systemone" }, firstTaskBody)
  );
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
  const config = { ...legacyDecider, semanticFailover: true, preserveDecisionOrder: true };
  for (const body of [firstTaskBody, continuedTaskBody]) {
    const result = await strategy.selectAsync(pool, scopedTaskContext(body, taskScope, config));
    assert.equal(result.model, "capable");
    assert.equal(result.preserveDecisionOrder, true);
    assert.deepEqual(
      result.ranking?.map((item) => item.model),
      ["capable", "capable", "cheap"]
    );
  }
  assert.equal(spy.requests.length, 1);
});

test("HTTP task cache can be disabled per combo", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const config = { ...legacyDecider, semanticFailover: true, taskCacheMinutes: 0 };
  for (const body of [firstTaskBody, continuedTaskBody]) {
    const result = await strategy.selectAsync(pool, scopedTaskContext(body, taskScope, config));
    assert.equal(result.ranking?.[0]?.model, "capable");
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
  const config = { ...legacyDecider, minConfidence: 0.65 };
  await strategy.selectAsync(pool, scopedTaskContext(firstTaskBody, taskScope, config));
  const rejected = await strategy.selectAsync(
    pool,
    scopedTaskContext(firstTaskBody, taskScope, config)
  );
  assert.match(rejected.reason, /low_confidence/);
  const continued = await strategy.selectAsync(
    pool,
    scopedTaskContext(continuedTaskBody, taskScope, config)
  );
  assert.equal(continued.model, "cheap");
  assert.equal(calls, 3);
});

test("decision-only models cannot be selected by Rules on disabled or rejected decisions", async () => {
  const config = { ...legacyDecider, minConfidence: 0.65, decisionOnlyModels: ["capable"] };
  for (const [enabled, confidence] of [
    [false, 0.9],
    [true, 0.2],
  ] as const) {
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
  const config = { ...legacyDecider, decisionOnlyModels: ["capable"] };
  const accepted = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spyDecider(picked("capable")).createDecider,
  });
  const result = await accepted.selectAsync(
    pool,
    scopedTaskContext(firstTaskBody, taskScope, config)
  );
  assert.equal(result.model, "capable");
  assert.equal(result.acceptedDecisionModel, "capable");

  const ordinary = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spyDecider(picked("cheap")).createDecider,
  });
  const first = await ordinary.selectAsync(
    pool,
    scopedTaskContext(firstTaskBody, taskScope, config)
  );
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
    strategy.selectAsync(
      pool,
      context({ decider: "systemone", decisionOnlyModels: ["cheap", "capable"] })
    ),
    /decision-only/i
  );
});

test("concurrent scoped external decisions coalesce, but independent tasks do not", async () => {
  let calls = 0;
  let release: () => void = () => {};
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: () => async () => {
      calls++;
      await barrier;
      return picked("capable");
    },
  });
  const a = strategy.selectAsync(pool, scopedTaskContext(firstTaskBody));
  const b = strategy.selectAsync(pool, scopedTaskContext(continuedTaskBody));
  const c = strategy.selectAsync(
    pool,
    scopedTaskContext(firstTaskBody, { ...taskScope, apiKeyId: "other" })
  );
  await Promise.resolve();
  release();
  const results = await Promise.all([a, b, c]);
  assert.equal(calls, 2);
  assert.ok(results.every((result) => result.model === "capable"));
  assert.match(results[1].reason, /coalesced/);
});

test("a retained message ID survives compaction; a new human turn still reclassifies", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const human = { id: "turn-1", role: "user", content: "implement the cache" };
  await strategy.selectAsync(
    pool,
    scopedTaskContext({ messages: [{ role: "user", content: "old" }, human] })
  );
  const continued = await strategy.selectAsync(
    pool,
    scopedTaskContext({ messages: [human, { role: "tool", content: "result" }] })
  );
  assert.match(continued.reason, /task decision reused/);
  await strategy.selectAsync(pool, scopedTaskContext({ messages: [{ ...human, id: "turn-2" }] }));
  assert.equal(spy.requests.length, 2);
});

test("a sibling account change keeps a semantic decision but selects a current account", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  await strategy.selectAsync(pool, scopedTaskContext(firstTaskBody));
  const changedAccounts = pool.map((candidate) => ({
    ...candidate,
    connectionId: candidate.connectionId + "-new",
  }));
  const result = await strategy.selectAsync(changedAccounts, scopedTaskContext(continuedTaskBody));
  assert.equal(result.connectionId, "b2-new");
  assert.match(result.reason, /task decision reused/);
  assert.equal(spy.requests.length, 1);
});

test("a late older classification cannot overwrite a newer generation", async () => {
  const pending: Array<(value: Awaited<ReturnType<Decider>>) => void> = [];
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: () => async () => new Promise((resolve) => pending.push(resolve)),
  });
  const config = { ...legacyDecider, contextAware: true };
  const contextA = {
    ...scopedTaskContext(firstTaskBody, taskScope, config),
    estimatedInputTokens: 1000,
  };
  const contextB = {
    ...scopedTaskContext(firstTaskBody, taskScope, config),
    estimatedInputTokens: 2000,
  };
  const first = strategy.selectAsync(pool, contextA);
  const second = strategy.selectAsync(pool, contextB);
  await Promise.resolve();
  assert.equal(pending.length, 2);
  pending[1](picked("cheap"));
  await second;
  pending[0](picked("capable"));
  await first;
  const result = await strategy.selectAsync(
    pool,
    scopedTaskContext(continuedTaskBody, taskScope, config)
  );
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
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const messages: unknown[] = [{ role: "user", content: "Design architecture and implement" }];
  const makeContext = () => {
    const ctx = context(
      { ...legacyDecider, phaseAware: true, taskCacheMinutes: 5 },
      { messages }
    );
    return {
      ...ctx,
      decision: {
        ...ctx.decision,
        taskScope: { apiKeyId: "key", conversationId: "session", comboId: "combo" },
      },
    };
  };
  const append = (name: string) =>
    messages.push(
      { role: "assistant", content: [{ type: "tool_use", name, input: {} }] },
      { role: "user", content: [{ type: "tool_result", content: "private" }] }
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

test("model roles are prompt hints; ordinary fallback still excludes decision-only models", async () => {
  const spy = spyDecider(picked("capable", 0.2));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const settings = {
    decider: "systemone",
    economyModel: "cheap",
    strategicModel: "capable",
    minConfidence: 0.5,
  };
  const fallback = await strategy.selectAsync(pool, context(settings));
  assert.equal(fallback.model, "capable");
  assert.match(spy.requests[0].instructions ?? "", /Prefer "cheap"/);
  assert.match(spy.requests[0].instructions ?? "", /Prefer "capable"/);
  fallbackPools.length = 0;
  await strategy.selectAsync(pool, context({ ...settings, decisionOnlyModels: ["cheap"] }));
  assert.equal(
    fallbackPools.at(-1)?.some((item) => item.model === "cheap"),
    false
  );
});

test("timeout falls back through Rules without local risk-driven selection", async () => {
  const spy = spyDecider({ ok: false, reason: "timeout" });
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const result = await strategy.selectAsync(
    pool,
    context(
      {
        decider: "systemone",
        economyModel: "cheap",
        strategicModel: "capable",
        decisionOnlyModels: ["capable"],
      },
      { messages: [{ role: "user", content: "Design the architecture" }] }
    )
  );
  assert.equal(result.model, "cheap");
  assert.match(result.reason, /fallback \(timeout\)/);
  assert.doesNotMatch(result.reason, /quality-cost risk/);
  assert.doesNotMatch(spy.requests[0].instructions ?? "", /Task risk:/);
});

test("legacy shadow setting uses one authoritative native Choice", async () => {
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
  assert.deepEqual(
    Object.keys(spy.requests[0]).filter((key) => key === "assessment"),
    []
  );
  assert.doesNotMatch(spy.requests[0].instructions ?? "", /Quality\/cost policy/);
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.doesNotMatch(result.reason, /fallback/);
});

test("task cache invalidates when operator weights sent to Jev change", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const config = { ...legacyDecider, taskCacheMinutes: 5, phaseAware: false };
  const weighted = (body: unknown, weights: ReturnType<typeof normalizeScoringWeights>) => ({
    ...scopedTaskContext(body, taskScope, config),
    weights,
  });
  const costFirst = normalizeScoringWeights({ costInv: 1 });
  const qualityFirst = normalizeScoringWeights({ quality: 1 });
  await strategy.selectAsync(pool, weighted(firstTaskBody, costFirst));
  await strategy.selectAsync(pool, weighted(continuedTaskBody, costFirst));
  assert.equal(spy.requests.length, 1);
  const result = await strategy.selectAsync(pool, weighted(continuedTaskBody, qualityFirst));
  assert.equal(spy.requests.length, 2);
  assert.doesNotMatch(result.reason, /task decision reused/);
  assert.match(spy.requests[1].instructions ?? "", /cost 0/);
  await strategy.selectAsync(pool, weighted(continuedTaskBody, qualityFirst));
  assert.equal(spy.requests.length, 2);
});

test("Jev priority keeps native Choice even when the weighted recommendation differs", async () => {
  const spy = spyDecider({
    ok: true,
    choice: "capable",
    confidence: 0.8,
    probabilities: { cheap: 0.3, capable: 0.7 },
    latencyMs: 1,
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
});

test("Jev confidence 0.98 remains accepted without optional assessment, including protected model", async () => {
  const spy = spyDecider({
    ok: true,
    choice: "capable",
    confidence: 0.98,
    probabilities: { cheap: 0.02, capable: 0.98 },
    latencyMs: 1,
  });
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const config = {
    decider: "systemone",
    decisionMethod: "multi",
    minConfidence: 0.5,
    economyModel: "cheap",
    decisionOnlyModels: ["capable"],
    preserveDecisionOrder: false,
  };
  const result = await strategy.selectAsync(pool, context(config));
  assert.equal(result.model, "capable");
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.equal(result.preserveDecisionOrder, true);
  assert.equal(Object.hasOwn(spy.requests[0], "assessment"), false);
  assert.doesNotMatch(result.reason, /fallback \(low_confidence\)/);
});
test("valid native Choice authorizes protected model even when confidence is low", async () => {
  const spy = spyDecider({
    ok: true,
    choice: "capable",
    confidence: 0.1,
    probabilities: { cheap: 0.4, capable: 0.6 },
    latencyMs: 1,
  });
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const result = await strategy.selectAsync(
    pool,
    context({
      decider: "systemone",
      decisionMethod: "multi",
      minConfidence: 0.5,
      economyModel: "cheap",
      decisionOnlyModels: ["capable"],
    })
  );
  assert.equal(result.model, "capable");
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.doesNotMatch(result.reason, /fallback/);
});

test("native Jev reevaluates every continuation despite old cache and confidence settings", async () => {
  const requests: DecisionChoiceRequest[] = [];
  const responses = [picked("cheap", 0.39), picked("capable", 0.33), picked("cheap", 0.42)];
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: () => async (request) => {
      requests.push(request);
      return responses[requests.length - 1];
    },
  });
  const config = {
    decider: "systemone",
    minConfidence: 0.5,
    confidenceFloor: 0.3,
    confidenceMargin: 0.15,
    taskCacheMinutes: 15,
    phaseAware: false,
    contextAware: false,
    includeModelCosts: false,
    decisionOnlyModels: ["capable"],
  };
  for (const [index, body] of [firstTaskBody, continuedTaskBody, continuedTaskBody].entries()) {
    const result = await strategy.selectAsync(pool, scopedTaskContext(body, taskScope, config));
    assert.equal(result.acceptedDecisionModel, responses[index].choice);
    assert.equal(result.model, responses[index].choice);
    assert.equal(result.recordTaskRecovery, undefined);
    assert.doesNotMatch(result.reason, /fallback|task decision reused/);
  }
  assert.equal(requests.length, 3);
  assert.doesNotMatch(requests[1].instructions ?? "", /Most recent observed activity|Recent observed work phase|Current local task phase/);
  assert.equal(requests[1].instructions, requests[2].instructions);
  assert.match(requests[0].options.cheap, /catalog input\/output rates incomplete/);
  assert.doesNotMatch(JSON.stringify(requests), /SECRET/);
});

test("a sole protected native target still requires Jev authorization", async () => {
  const spy = spyDecider({ ok: true, choice: "capable", confidence: 1,
    probabilities: { capable: 1 }, latencyMs: 1 });
  const strategy = new DecisionStrategyImpl({
    fallback: rules, isEnabled: () => true, createDecider: spy.createDecider,
  });
  const config = { decider: "systemone", decisionOnlyModels: ["capable"] };
  const result = await strategy.selectAsync(pool.slice(1), context(config));
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.equal(spy.requests.length, 1);
  assert.deepEqual(Object.keys(spy.requests[0].options), ["capable"]);
  const unavailable = new DecisionStrategyImpl({
    fallback: rules, isEnabled: () => true,
    createDecider: spyDecider({ ok: false, reason: "timeout" }).createDecider,
  });
  await assert.rejects(unavailable.selectAsync(pool.slice(1), context(config)), /No ordinary fallback candidates/);
});

test("native Jev receives a safe visual state for an explicit image-only request", async () => {
  const spy = spyDecider(picked("capable"));
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  const body = { messages: [
    { role: "user", content: "old architecture goal" },
    { role: "user", content: [{ type: "image_url", image_url: { url: "PRIVATE_IMAGE" } }] },
  ] };
  const result = await strategy.selectAsync(pool, {
    ...context({ decider: "systemone" }, body), requestHasVision: true,
  });
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.equal(spy.requests.length, 1);
  assert.match(spy.requests[0].state, /visual understanding/);
  assert.match(spy.requests[0].instructions ?? "", /Visual input present: yes/);
  assert.doesNotMatch(JSON.stringify(spy.requests), /PRIVATE_IMAGE|old architecture goal/);
});

test("six-model native menu conveys roles, descriptions and cost preferences without overriding Choice", async () => {
  const roles = [
    ["economy", "Routine implementation and tests", "Corrige un error sencillo de TypeScript"],
    ["architect", "Architecture and strategic planning", "Diseña la arquitectura de autenticación"],
    ["advanced", "Difficult engineering and concurrency", "Diagnose a race condition in the transaction layer"],
    ["migration", "Coordinated repository-wide migrations", "Migra múltiples paquetes con cambios coordinados"],
    ["visual", "UI, UX and visual analysis", "Review this dashboard layout"],
    ["research", "Repository exploration and documentation", "Investiga el repositorio sin modificar archivos"],
  ] as const;
  const candidates = roles.map(([model], index) => ({
    ...pool[0], model, connectionId: `account-${index}`, costPer1MTokens: index + 1,
    pricingSource: "catalog" as const,
    catalogPricing: { input: index + 1, output: index + 2 },
  }));
  const config = {
    decider: "systemone",
    economyModel: "economy",
    strategicModel: "architect",
    modelRoles: { advanced: "advanced", migration: "large-scale", visual: "specialist", research: "research" },
    descriptions: Object.fromEntries(roles.map(([model, description]) => [model, description])),
    decisionOnlyModels: ["architect", "migration"],
    minConfidence: 0.9,
    taskCacheMinutes: 15,
  };
  const weights = normalizeScoringWeights({ quality: 0.4, costInv: 0.3, taskFit: 0.2, reliability: 0.1 });
  for (const [choice, , prompt] of roles) {
    const spy = spyDecider({
      ok: true, choice, confidence: 0.2,
      probabilities: Object.fromEntries(roles.map(([id]) => [id, id === choice ? 0.3 : 0.14])),
      latencyMs: 1,
    });
    const strategy = new DecisionStrategyImpl({
      fallback: rules, isEnabled: () => true, createDecider: spy.createDecider,
    });
    const result = await strategy.selectAsync(candidates, {
      ...context(config, { messages: [{ role: "user", content: prompt }] }),
      weights,
      requestHasVision: choice === "visual",
    });
    assert.equal(result.model, choice);
    assert.equal(result.acceptedDecisionModel, choice);
    assert.equal(result.preserveDecisionOrder, true);
    assert.equal(spy.requests.length, 1);
    assert.equal(spy.requests[0].state, prompt);
    assert.deepEqual(Object.keys(spy.requests[0].options), roles.map(([id]) => id));
    for (const [index, [id, description]] of roles.entries()) {
      assert.ok(spy.requests[0].options[id].includes(description));
      assert.ok(spy.requests[0].options[id].includes(`${index + 1} per 1M uncached input tokens`));
    }
    const hints = spy.requests[0].instructions ?? "";
    for (const id of roles.map(([model]) => model)) assert.ok(hints.includes(JSON.stringify(id)));
    assert.match(hints, /quality 0\.4, cost 0\.3/);
    if (choice === "visual") assert.match(hints, /Visual input present: yes/);
    assert.ok(fallbackPools.at(-1)?.every((candidate) => candidate.model === choice));
    assert.doesNotMatch(result.reason, /fallback|task decision reused/);
  }
});

test("native deadline and thrown decider errors use only ordinary fallback candidates", async () => {
  const config = { decider: "systemone", timeoutMs: 100, decisionOnlyModels: ["capable"] };
  for (const [createDecider, reason] of [
    [() => () => new Promise<Awaited<ReturnType<Decider>>>(() => {}), "timeout"],
    [() => async () => { throw new Error("PRIVATE DB ERROR"); }, "network_error"],
  ] as const) {
    const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider });
    const result = await strategy.selectAsync(pool, context(config));
    assert.equal(result.model, "cheap");
    assert.equal(result.acceptedDecisionModel, undefined);
    assert.ok(result.reason.includes(`fallback (${reason})`));
    assert.doesNotMatch(result.reason, /PRIVATE DB ERROR/);
  }
});

test("native Jev receives bounded direct activity evidence without private tool data", async () => {
  const variants = [
    ["PRIVATE_TOOL"],
    ["Read", "Grep", "PRIVATE_TOOL"],
    ["Read", "Grep", "PRIVATE_TOOL", "PRIVATE_TOOL"],
    ["TaskUpdate"],
    [],
  ];
  const config = {
    decider: "systemone",
    decisionOnlyModels: ["capable"],
    economyModel: "cheap",
    strategicModel: "capable",
  };
  for (const winner of ["cheap", "capable"]) {
    const spy = spyDecider(picked(winner, 0.39));
    const strategy = new DecisionStrategyImpl({
      fallback: rules,
      isEnabled: () => true,
      createDecider: spy.createDecider,
    });
    let baseline: DecisionChoiceRequest["options"] | undefined;
    for (const names of variants) {
      const body = {
        messages: [
          { role: "user", content: "Implement the cache" },
          ...names.flatMap((name) => [
            { role: "assistant", content: [{ type: "tool_use", name, input: { path: "PRIVATE_PATH" } }] },
            { role: "user", content: [{ type: "tool_result", content: "PRIVATE_OUTPUT" }] },
          ]),
          ...(names.length ? [] : [{ role: "tool", content: "PRIVATE_OUTPUT" }]),
        ],
      };
      const result = await strategy.selectAsync(pool, context(config, body));
      const { state, options, instructions } = spy.requests[spy.requests.length - 1];
      const wire = { state, options, instructions };
      baseline ??= options;
      assert.deepEqual(options, baseline);
      assert.match(state, /Implement the cache/);
      assert.equal(result.acceptedDecisionModel, winner);
      assert.equal(result.model, winner);
      assert.equal(result.preserveDecisionOrder, true);
      assert.equal(result.recordTaskRecovery, undefined);
      assert.doesNotMatch(result.reason, /fallback|task decision reused|PRIVATE_/);
      assert.doesNotMatch(JSON.stringify(wire), /PRIVATE_|corroborated|unsupported_tool|Recent observed work phase|Current local task phase|Most recent observed activity/);
      if (names.length === 3) {
        assert.match(result.reason, /phase=research/);
        assert.match(result.reason, /latestActivity=unknown/);
        assert.match(result.reason, /activityReason=unsupported_tool/);
      }
    }
    assert.equal(spy.requests.length, variants.length);
  }
});

test("native classifier fault cannot veto a valid protected Jev Choice or change the wire", async () => {
  const spy = spyDecider(picked("capable", 0.33));
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const config = { decider: "systemone", decisionOnlyModels: ["capable"] };
  const normal = {
    messages: [
      { role: "user", content: "Implement the cache" },
      { role: "assistant", content: [{ type: "tool_use", name: "opaque" }] },
      { role: "user", content: [{ type: "tool_result", content: "PRIVATE_OUTPUT" }] },
    ],
  };
  const first = await strategy.selectAsync(pool, context(config, normal));
  Object.defineProperty(normal.messages[1], "content", {
    get() { throw new Error("PRIVATE_CLASSIFIER_FAILURE"); },
  });
  const second = await strategy.selectAsync(pool, context(config, normal));
  assert.equal(spy.requests.length, 2);
  for (const result of [first, second]) {
    assert.equal(result.model, "capable");
    assert.equal(result.acceptedDecisionModel, "capable");
    assert.equal(result.observedTaskPhase, "unknown");
    assert.equal(result.preserveDecisionOrder, true);
    assert.doesNotMatch(result.reason, /fallback|PRIVATE_/);
  }
  const wire = ({ state, options, instructions }: DecisionChoiceRequest) => ({
    state, options, instructions,
  });
  assert.deepEqual(wire(spy.requests[0]), wire(spy.requests[1]));
  assert.match(second.reason, /unknownReason=analysis_failed/);
});

test("native Choice receives bounded context and separate price evidence without a local veto", async () => {
  const spy = spyDecider(picked("capable", 0.39));
  const lookupCalls: string[] = [];
  const strategy = new DecisionStrategyImpl({
    fallback: rules,
    isEnabled: () => true,
    createDecider: spy.createDecider,
    contextLimitLookup: async ({ model }) => {
      lookupCalls.push(model);
      return model === "cheap"
        ? { window: 1000000, input: 1000000 }
        : { window: 500000, input: 480000 };
    },
  });
  const distinct = pool.slice(0, 2).map((candidate) => ({
    ...candidate,
    pricingSource: "catalog" as const,
    catalogPricing: candidate.model === "cheap" ? { input: 1, output: 2 } : { input: 3, output: 20 },
  }));
  const result = await strategy.selectAsync(distinct, {
    ...context({ decider: "systemone", decisionOnlyModels: ["capable"] }),
    estimatedInputTokens: 600000,
    nativeContext: { requestedOutputTokens: 10000 },
  });
  assert.equal(spy.requests.length, 1);
  assert.deepEqual(new Set(lookupCalls), new Set(["cheap", "capable"]));
  assert.deepEqual(Object.keys(spy.requests[0].options), ["cheap", "capable"]);
  assert.match(spy.requests[0].options.capable, /\$3 per 1M uncached input tokens/);
  assert.match(spy.requests[0].options.capable, /\$20 per 1M output tokens/);
  assert.match(spy.requests[0].options.capable, /may require context compaction/);
  assert.match(result.reason, /contextEvidence=2\/2; selectedContextFit=may_require_compaction/);
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.equal(result.model, "capable");
  assert.equal(result.preserveDecisionOrder, true);
});

test("native tie and local account-scoring fault preserve the explicit Jev model", async () => {
  const spy = spyDecider({
    ok: true,
    choice: "capable",
    probabilities: { cheap: 0.5, capable: 0.5 },
    confidence: 0,
    latencyMs: 1,
  });
  const strategy = new DecisionStrategyImpl({
    fallback: {
      ...rules,
      select: () => { throw new Error("PRIVATE_SCORING_FAILURE"); },
    },
    isEnabled: () => true,
    createDecider: spy.createDecider,
  });
  const result = await strategy.selectAsync(pool, context({ decider: "systemone" }));
  assert.equal(spy.requests.length, 1);
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.equal(result.model, "capable");
  assert.equal(result.connectionId, "b1");
  assert.equal(result.preserveDecisionOrder, true);
  assert.deepEqual(result.ranking?.map(({ model }) => model), ["capable", "capable", "cheap"]);
  assert.match(result.reason, /choiceMargin=0; choiceEntropy=1/);
  assert.doesNotMatch(result.reason, /fallback|PRIVATE_SCORING_FAILURE/);
});

test("legacy semantic analysis configuration never dispatches an auxiliary model", async () => {
  const config = { decider: "systemone", taskIntelligence: { mode: "semantic", model: "p/cheap" } };
  const input = context(config, { messages: [{ role: "user", content: "Review the architecture" }] });
  const target = { kind: "model" as const, stepId: "a", executionKey: "a", modelStr: "p/cheap", provider: "p", providerId: null, connectionId: "a1", weight: 1, label: null };
  let calls = 0;
  const spy = spyDecider(picked("capable", 0.2));
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  const result = await strategy.selectAsync(pool, {
    ...input,
    decision: { ...input.decision, classifierTargets: [target], dispatch: async () => {
      calls++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ phase: "review", complexity: "high", nextAction: "testing", confidence: 0.95 }) } }] });
    } },
  });
  assert.equal(calls, 0);
  assert.equal(spy.requests.length, 1);
  assert.doesNotMatch(spy.requests[0].instructions ?? "", /Auxiliary estimated complexity/);
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.equal(result.model, "capable");
});

test("invalid stored Task Intelligence does not suppress a valid native Jev decision", async () => {
  const spy = spyDecider(picked("capable", 0.2));
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  const result = await strategy.selectAsync(pool, context({
    decider: "systemone", taskIntelligence: { mode: "hybrid", timeoutMs: -1 },
  }));
  assert.equal(spy.requests.length, 1);
  assert.equal(result.acceptedDecisionModel, "capable");
  assert.doesNotMatch(result.reason, /taskIntelligence=/);
});

test("native Jev never receives a reported exhausted model when other models are usable", async () => {
  const candidatePool = [
    { ...pool[0], quotaReadingKnown: true, quotaRemaining: 0 },
    { ...pool[1], quotaReadingKnown: true, quotaRemaining: 42 },
    { ...pool[2], model: "other", quotaReadingKnown: false, quotaRemaining: 0 },
  ];
  const spy = spyDecider({
    ...picked("capable"), probabilities: { capable: 0.8, other: 0.2 },
  });
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true, createDecider: spy.createDecider });
  const result = await strategy.selectAsync(candidatePool, context({ decider: "systemone" }));
  assert.equal(spy.requests.length, 1);
  assert.deepEqual(Object.keys(spy.requests[0].options), ["capable", "other"]);
  assert.equal(result.acceptedDecisionModel, "capable");
});

test("native Choice receives distinct next-work states for the same goal", async () => {
  const requests: DecisionChoiceRequest[] = [];
  const strategy = new DecisionStrategyImpl({ fallback: rules, isEnabled: () => true,
    createDecider: () => async (request) => {
      requests.push(request);
      return picked(request.state.includes("test_failure") ? "capable" : "cheap");
    },
  });
  const make = (progress: string, output: string, exit_code: number) => ({ messages: [
    { role: "user", content: "Implement and verify the cache" },
    { role: "assistant", content: progress },
    { role: "tool", content: output, exit_code },
  ] });
  const config = { decider: "systemone", taskIntelligence: { mode: "semantic", model: "p/cheap" } };
  const routine = await strategy.selectAsync(pool, context(config, make("I will run a routine check.", "ok", 0)));
  const failure = await strategy.selectAsync(pool, context(config, make("I need to diagnose the failing check.", "AssertionError PRIVATE_OUTPUT", 1)));
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0].state, requests[1].state);
  assert.equal(routine.acceptedDecisionModel, "cheap");
  assert.equal(failure.acceptedDecisionModel, "capable");
  assert.match(routine.reason, /agentState=direct/);
  assert.match(failure.reason, /agentState=direct/);
  assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_OUTPUT/);
  assert.doesNotMatch(failure.reason, /diagnose the failing check|AssertionError/);
});
