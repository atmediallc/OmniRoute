import test from "node:test";
import assert from "node:assert/strict";
import { enrichTaskIntelligence } from "../../../open-sse/services/decision/taskIntelligence.ts";
import { TaskIntelligenceGuard } from "../../../open-sse/services/decision/taskIntelligenceGuard.ts";
import { decisionDepth } from "../../../open-sse/services/decision/scope.ts";
import type { DecisionRoutingContext } from "../../../open-sse/services/decision/factory.ts";
import type { TaskPhaseSignal } from "../../../open-sse/services/decision/taskPhase.ts";

const target = { kind: "model" as const, stepId: "a", executionKey: "a", modelStr: "openai/cheap",
  provider: "openai", providerId: null, connectionId: "account-a", weight: 1, label: null };
const turn = { state: "PRIVATE_GOAL", source: "messages" as const, index: 0, continuation: true };
const phase: TaskPhaseSignal = { phase: "unknown", boundary: 1, recentActivities: [["unknown"], ["testing"]] };
const config = { mode: "hybrid" as const, model: target.modelStr, timeoutMs: 500 };
const response = (value: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
const answer = { phase: "debugging", complexity: "high", nextAction: "testing", confidence: 0.95 };

test("classifier receives only finite evidence by default and cannot return a model", async () => {
  let calls = 0;
  const decision: DecisionRoutingContext = {
    body: { messages: [{ role: "user", content: "PRIVATE_GOAL" }, { role: "tool", content: "PRIVATE_OUTPUT" }] },
    classifierTargets: [target], apiKeyAllowedConnections: ["account-a"],
    dispatch: async (body, model, actual) => {
      calls++;
      assert.equal(decisionDepth(), 1);
      assert.equal(model, target.modelStr);
      assert.equal(actual && "kind" in actual && actual.taskIntelligenceAuxiliary, true);
      assert.deepEqual(actual && "kind" in actual && actual.allowedConnectionIds, ["account-a"]);
      assert.equal(body.stream, false);
      assert.doesNotMatch(JSON.stringify(body), /PRIVATE_GOAL|PRIVATE_OUTPUT/);
      return response(answer);
    },
  };
  const result = await enrichTaskIntelligence(config, decision, turn, phase);
  assert.equal(calls, 1);
  assert.equal(result.status, "classified");
  assert.equal(result.resolvedPhase, "debugging");
  assert.match(result.hint!, /Jev alone chooses/);
});

test("local and known-mixed hybrid do not dispatch; denied accounts fail open to Jev", async () => {
  const decision: DecisionRoutingContext = { classifierTargets: [target],
    apiKeyAllowedConnections: ["different"], dispatch: async () => { assert.fail("unexpected dispatch"); } };
  assert.equal((await enrichTaskIntelligence({ mode: "local" }, decision, turn, phase)).status, "local");
  const mixed = await enrichTaskIntelligence(config, decision, turn, { ...phase, recentActivities: [["implementation", "testing"]] });
  assert.equal(mixed.status, "local");
  assert.equal(mixed.resolvedPhase, "mixed");
  assert.equal((await enrichTaskIntelligence(config, decision, turn, phase)).status, "unavailable");
});

test("timeout and cancellation never wait for an uncooperative provider", async () => {
  let signal: AbortSignal | null | undefined;
  const decision: DecisionRoutingContext = { classifierTargets: [target],
    dispatch: async (_body, _model, actual) => {
      signal = actual?.modelAbortSignal;
      return new Promise<Response>(() => {});
    },
  };
  const result = await enrichTaskIntelligence(config, decision, turn, phase);
  assert.equal(result.status, "timeout");
  assert.equal(result.timeoutStage, "dispatch");
  assert.equal(signal?.aborted, true);
  const controller = new AbortController();
  const pending = enrichTaskIntelligence(config, { ...decision, signal: controller.signal }, turn, phase);
  controller.abort();
  assert.equal((await pending).status, "cancelled");
});

test("invalid, unavailable and protected classifier responses remain non-authoritative", async () => {
  const decision: DecisionRoutingContext = { classifierTargets: [target], dispatch: async () => response({ ...answer, model: "premium" }) };
  assert.equal((await enrichTaskIntelligence(config, decision, turn, phase)).status, "abstained");
  assert.equal((await enrichTaskIntelligence(config, { ...decision, dispatch: async () => { throw Error("PRIVATE"); } }, turn, phase)).status, "unavailable");
  assert.equal((await enrichTaskIntelligence(config, { ...decision, config: { valid: true, config: { decider: "systemone", decisionOnlyModels: ["cheap"] } } }, turn, phase)).status, "unavailable");
});

test("an inventory-only classifier is resolved lazily and dispatched independently of the execution menu", async () => {
  const external = { ...target, modelStr: "openai/inventory-only" };
  let resolves = 0;
  let calls = 0;
  const decision: DecisionRoutingContext = {
    classifierTargets: [],
    classifierResolver: async (signal) => {
      assert.equal(signal.aborted, false);
      resolves++;
      return external;
    },
    apiKeyAllowedConnections: ["account-a"],
    dispatch: async (_body, model) => {
      calls++;
      assert.equal(model, external.modelStr);
      return response(answer);
    },
  };
  const selected = { ...config, model: external.modelStr };
  assert.equal((await enrichTaskIntelligence({ mode: "local" }, decision, turn, phase)).status, "local");
  assert.equal(resolves, 0);
  assert.equal((await enrichTaskIntelligence(selected, decision, turn, phase)).status, "classified");
  assert.equal(resolves, 1);
  assert.equal(calls, 1);
  assert.equal((await enrichTaskIntelligence(selected, { ...decision, apiKeyAllowedConnections: ["other"] }, turn, phase)).status, "unavailable");
  assert.equal(calls, 1);
});

test("inventory lookup shares the auxiliary deadline and never dispatches late", async () => {
  let dispatches = 0;
  let lookupSignal: AbortSignal | undefined;
  let release: ((value: typeof target) => void) | undefined;
  const pending = enrichTaskIntelligence(config, {
    classifierResolver: (signal) => {
      lookupSignal = signal;
      return new Promise((resolve) => { release = resolve; });
    },
    dispatch: async () => {
      dispatches++;
      return response(answer);
    },
  }, turn, phase);
  const result = await pending;
  assert.equal(result.status, "timeout");
  assert.equal(result.timeoutStage, "lookup");
  assert.equal(lookupSignal?.aborted, true);
  release?.(target);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dispatches, 0);
});

test("HTTP errors are unavailable rather than an analytical abstention", async () => {
  const result = await enrichTaskIntelligence(config, {
    classifierTargets: [target],
    dispatch: async () => new Response("private upstream error", { status: 429 }),
  }, turn, phase);
  assert.equal(result.status, "unavailable");
  assert.doesNotMatch(JSON.stringify(result), /private upstream error/);
});

test("a stalled successful response body is cancelled at the auxiliary deadline", async () => {
  let cancelled = false;
  const result = await enrichTaskIntelligence(config, {
    classifierTargets: [target],
    dispatch: async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    })),
  }, turn, phase);
  assert.equal(result.status, "timeout");
  assert.equal(result.timeoutStage, "response");
  assert.equal(cancelled, true);
});


test("analysis timeout permits explicit bounded latency without changing the default", async () => {
  const { taskIntelligenceConfigSchema, TASK_INTELLIGENCE_DEFAULTS } =
    await import("../../../open-sse/services/decision/taskIntelligenceConfig.ts");
  for (const timeoutMs of [500, 1500, 3000, 5000]) {
    assert.equal(taskIntelligenceConfigSchema.safeParse({ ...config, timeoutMs }).success, true);
  }
  for (const timeoutMs of [499, 5001, Infinity]) {
    assert.equal(taskIntelligenceConfigSchema.safeParse({ ...config, timeoutMs }).success, false);
  }
  assert.equal(TASK_INTELLIGENCE_DEFAULTS.timeoutMs, 1500);
});


test("hybrid analysis can use explicit tool failures without exposing raw output", async () => {
  let calls = 0;
  const opaque = { ...phase, recentActivities: [["unknown"]] } as TaskPhaseSignal;
  const decision: DecisionRoutingContext = {
    body: { messages: [{ role: "user", content: "PRIVATE_GOAL" }, { role: "tool", is_error: true, content: "PRIVATE_OUTPUT" }] },
    classifierTargets: [target],
    dispatch: async (body) => {
      calls++;
      assert.doesNotMatch(JSON.stringify(body), /PRIVATE_/);
      return response(answer);
    },
  };
  const result = await enrichTaskIntelligence(config, decision, turn, opaque);
  assert.equal(calls, 1);
  assert.equal(result.status, "classified");
  assert.equal(result.resolvedPhase, "unknown");
});


test("abstention telemetry distinguishes invalid and low-confidence answers without leaking content", async () => {
  for (const [value, reason] of [
    [{ ...answer, nextAction: "PRIVATE_OUTPUT" }, "invalid_response"],
    [{ ...answer, confidence: 0.51 }, "low_confidence"],
  ] as const) {
    const result = await enrichTaskIntelligence({ ...config, minConfidence: 0.85 }, {
      classifierTargets: [target],
      dispatch: async () => response(value),
    }, turn, phase);
    assert.equal(result.status, "abstained");
    assert.equal(result.abstentionReason, reason);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_OUTPUT/);
  }
});


test("hybrid trusts corroborated evidence for routing without inventing a resolved phase", async () => {
  const corroborated: TaskPhaseSignal = {
    ...phase,
    phase: "research",
    activity: {
      goalPhase: "planning", activePhase: "research", latestActivity: "unknown",
      previousActivity: "research", confidence: "medium", source: "corroborated",
      counts: { research: 2, unknown: 1 }, unknownReasons: { unsupported_shell_command: 1 },
      historyTruncated: false,
    },
  };
  const result = await enrichTaskIntelligence(config, {
    classifierTargets: [target],
    dispatch: async () => { assert.fail("corroborated work needs no auxiliary call"); },
  }, turn, corroborated);
  assert.equal(result.status, "local");
  assert.equal(result.resolvedPhase, "unknown");
});

test("hybrid skips concurrent and repeatedly failing analysis without blocking Jev", async () => {
  let now = 0;
  let calls = 0;
  const guard = new TaskIntelligenceGuard(() => now);
  const decision: DecisionRoutingContext = {
    analysisScope: { apiKeyId: "key-a", comboId: "combo-a" },
    classifierTargets: [target],
    dispatch: async () => { calls++; return new Promise<Response>(() => {}); },
  };
  const first = enrichTaskIntelligence(config, decision, turn, phase, guard);
  const busy = await enrichTaskIntelligence(config, decision, turn, phase, guard);
  assert.equal(busy.status, "deferred");
  assert.equal(busy.deferredReason, "busy");
  assert.equal((await first).status, "timeout");
  const deferred = await enrichTaskIntelligence(config, decision, turn, phase, guard);
  assert.equal(deferred.deferredReason, "backoff");
  assert.equal(calls, 1);
  const healthy = { ...decision, dispatch: async () => { calls++; return response(answer); } };
  assert.equal((await enrichTaskIntelligence(config, {
    ...healthy, analysisScope: { apiKeyId: "key-b", comboId: "combo-a" },
  }, turn, phase, guard)).status, "classified");
  now += 30_000;
  assert.equal((await enrichTaskIntelligence(config, healthy, turn, phase, guard)).status, "classified");
  assert.equal((await enrichTaskIntelligence(config, healthy, turn, phase, guard)).status, "classified");
  assert.equal(calls, 4);
});


test("keyless hybrid uses the trusted combo guard and malformed envelopes abstain", async () => {
  let calls = 0;
  const guard = new TaskIntelligenceGuard(() => 0);
  const decision: DecisionRoutingContext = {
    analysisScope: { apiKeyId: null, comboId: "keyless-combo" },
    classifierTargets: [target],
    dispatch: async () => { calls++; return new Response("not JSON"); },
  };
  const first = await enrichTaskIntelligence(config, decision, turn, phase, guard);
  assert.equal(first.status, "abstained");
  assert.equal(first.abstentionReason, "invalid_response");
  assert.equal((await enrichTaskIntelligence(config, decision, turn, phase, guard)).deferredReason, "backoff");
  assert.equal(calls, 1);
});

test("a response delivered after the monotonic deadline cannot contribute evidence", async () => {
  const decision: DecisionRoutingContext = {
    classifierTargets: [target],
    dispatch: async () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 550);
      return response(answer);
    },
  };
  const result = await enrichTaskIntelligence(config, decision, turn, phase);
  assert.equal(result.status, "timeout");
  assert.doesNotMatch(result.hint ?? "", /Auxiliary inferred/);
});


test("hybrid uses partial mixed evidence locally unless the latest batch failed", async () => {
  const partial: TaskPhaseSignal = { ...phase, recentActivities: [["implementation", "unknown"]] };
  let calls = 0;
  const decision: DecisionRoutingContext = {
    classifierTargets: [target],
    dispatch: async () => { calls++; return response(answer); },
    body: { messages: [
      { role: "user", content: "goal" },
      { role: "tool", is_error: true },
      { role: "assistant", content: "retry" },
      { role: "tool", is_error: false },
    ] },
  };
  const local = await enrichTaskIntelligence(config, decision, turn, partial);
  assert.equal(local.status, "local");
  assert.equal(local.resolvedPhase, "unknown");
  assert.match(local.hint ?? "", /Partial recent observed activity/);
  assert.equal(calls, 0);
  const failed = await enrichTaskIntelligence(config, {
    ...decision,
    body: { messages: [{ role: "user", content: "goal" }, { role: "tool", is_error: true }] },
  }, turn, partial);
  assert.equal(failed.status, "classified");
  assert.equal(calls, 1);
});
