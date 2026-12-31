/**
 * Decision routing, step 8: the strict decision block in the combo save schema, at the top
 * level (`config.decision`, what the dashboard writes) and nested (`config.auto.decision`).
 * No secret is storable: `apiKey` is rejected; the credential is a `connectionId` reference.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  createComboSchema,
  updateComboSchema,
} from "../../../src/shared/validation/schemas/combo.ts";
import { decisionRoutingConfigSchema, resolveDecisionRoutingConfig } from "../../../open-sse/services/decision/schema.ts";

const base = {
  name: "decision-combo",
  strategy: "auto" as const,
  models: [{ kind: "model" as const, model: "openai/gpt-4o-mini" }],
};

const valid = {
  decider: "http",
  baseUrl: "https://decider.example/v1",
  wire: "openai-chat",
  model: "qwen-small",
  connectionId: "conn-1",
  timeoutMs: 1500,
  minConfidence: 0.6,
  descriptions: { "gpt-4o-mini": "cheap drafts" },
};

test("a full decision block is accepted at the top level and under config.auto", () => {
  const top = createComboSchema.parse({
    ...base,
    config: { routerStrategy: "decision", decision: valid },
  });
  assert.deepEqual(top.config?.decision, valid);
  const nested = updateComboSchema.parse({
    config: { auto: { routerStrategy: "decision", decision: { decider: "systemone" } } },
  });
  assert.deepEqual(
    (nested.config as { auto?: { decision?: unknown } } | undefined)?.auto?.decision,
    { decider: "systemone" }
  );
});

test("a plain-text apiKey (or any unknown field) is rejected — top level and nested", () => {
  for (const config of [
    { decision: { ...valid, apiKey: "sk-plain" } },
    { auto: { decision: { decider: "systemone", apiKey: "sk-plain" } } },
    { decision: { decider: "systemone", extra: true } },
  ]) {
    assert.equal(
      createComboSchema.safeParse({ ...base, config }).success,
      false,
      JSON.stringify(config)
    );
  }
});

test("decider and wire are closed enums", () => {
  assert.equal(decisionRoutingConfigSchema.safeParse({ decider: "local" }).success, false);
  assert.equal(decisionRoutingConfigSchema.safeParse({ decider: "decisions" }).success, false);
  assert.equal(
    decisionRoutingConfigSchema.safeParse({ decider: "http", wire: "decisions" }).success,
    false
  );
});

test("baseUrl: http(s) only, ≤500 chars, no credentials, query or fragment", () => {
  for (const baseUrl of [
    "ftp://decider.example",
    "https://user:pw@decider.example",
    "https://decider.example/?key=1",
    "https://decider.example/#x",
    `https://decider.example/${"a".repeat(500)}`,
  ]) {
    assert.equal(
      decisionRoutingConfigSchema.safeParse({ decider: "http", baseUrl }).success,
      false,
      baseUrl
    );
  }
});

test("timeoutMs is an integer in [100, 5000]; minConfidence in [0, 1]; model ≤200", () => {
  const ok = (extra: Record<string, unknown>) =>
    decisionRoutingConfigSchema.safeParse({ decider: "systemone", ...extra }).success;
  assert.equal(ok({ timeoutMs: 100 }), true);
  assert.equal(ok({ timeoutMs: 5000 }), true);
  assert.equal(ok({ timeoutMs: 99 }), false);
  assert.equal(ok({ timeoutMs: 5001 }), false);
  assert.equal(ok({ timeoutMs: 1500.5 }), false);
  assert.equal(ok({ minConfidence: 1.01 }), false);
  assert.equal(ok({ minConfidence: -0.1 }), false);
  assert.equal(ok({ model: "m".repeat(201) }), false);
});

test("descriptions: at most 50 entries, key ≤300 and value ≤1000 characters", () => {
  const ok = (descriptions: Record<string, string>) =>
    decisionRoutingConfigSchema.safeParse({ decider: "systemone", descriptions }).success;
  const fifty = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`m${i}`, "d"]));
  assert.equal(ok(fifty), true);
  assert.equal(ok({ ...fifty, extra: "d" }), false);
  assert.equal(ok({ ["k".repeat(301)]: "d" }), false);
  assert.equal(ok({ m: "d".repeat(1001) }), false);
});

test("optional agentic settings round-trip and reject invalid values", () => {
  const decision = {
    decider: "systemone", semanticFailover: true, preserveDecisionOrder: true,
    taskCacheMinutes: 30, contextAware: true,
  };
  assert.deepEqual(createComboSchema.parse({ ...base, config: { decision } }).config?.decision, decision);
  for (const extra of [
    { taskCacheMinutes: -1 }, { taskCacheMinutes: 61 }, { taskCacheMinutes: 0.5 },
    { semanticFailover: "true" }, { preserveDecisionOrder: 1 }, { contextAware: "yes" },
  ]) {
    assert.equal(decisionRoutingConfigSchema.safeParse({ decider: "systemone", ...extra }).success, false);
  }
});


test("decision candidate limit is optional and bounded from 2 to 50", () => {
  const decision = { decider: "systemone", maxCandidates: 6 };
  assert.deepEqual(createComboSchema.parse({ ...base, config: { decision } }).config?.decision, decision);
  for (const maxCandidates of [0, 1, 2.5, 51, "6", null]) {
    assert.equal(decisionRoutingConfigSchema.safeParse({ decider: "systemone", maxCandidates }).success, false);
  }
  assert.equal(decisionRoutingConfigSchema.safeParse({ decider: "systemone", maxCandidates: 2 }).success, true);
  assert.equal(decisionRoutingConfigSchema.safeParse({ decider: "systemone", maxCandidates: 50 }).success, true);
});

test("decision method and extra model roles round-trip and reject invalid shapes", () => {
  const decision = {
    decider: "systemone",
    decisionMethod: "multi",
    modelRoles: { "gpt-4o-mini": "advanced", claude: "specialist", researcher: "research" },
  };
  assert.deepEqual(
    createComboSchema.parse({ ...base, config: { decision } }).config?.decision,
    decision
  );
  for (const decisionMethod of ["compare", "", null, 1]) {
    assert.equal(
      decisionRoutingConfigSchema.safeParse({ decider: "systemone", decisionMethod }).success,
      false
    );
  }
  assert.equal(
    decisionRoutingConfigSchema.safeParse({ decider: "systemone", modelRoles: { m: "economy", n: "strategic", both: "both" } }).success,
    true
  );
  assert.equal(
    decisionRoutingConfigSchema.safeParse({ decider: "systemone", modelRoles: { m: "invalid-role" } }).success,
    false
  );
  const tooMany = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`m${i}`, "advanced"]));
  assert.equal(
    decisionRoutingConfigSchema.safeParse({ decider: "systemone", modelRoles: tooMany }).success,
    false
  );
});

test("task intelligence config is optional, bounded and rejects secrets or unexpected fields", () => {
  const taskIntelligence = { mode: "hybrid", model: "openai/gpt-4o-mini", timeoutMs: 1500, minConfidence: 0.85, includeGoalText: false };
  const decision = { decider: "systemone", taskIntelligence };
  assert.deepEqual(createComboSchema.parse({ ...base, config: { decision } }).config?.decision, decision);
  for (const invalid of [{ timeoutMs: 2001 }, { minConfidence: 1 }, { model: "bare-combo" }, { apiKey: "secret" }, { mode: "invalid" }, { includeGoalText: "yes" }]) {
    assert.equal(decisionRoutingConfigSchema.safeParse({ decider: "systemone", taskIntelligence: { ...taskIntelligence, ...invalid } }).success, false);
  }
});

test("corrupt stored auxiliary settings disable only Task Intelligence, not native Jev", () => {
  const invalid = { decider: "systemone", model: "jev-1.16.0", taskIntelligence: { mode: "hybrid", timeoutMs: -1 } };
  assert.equal(decisionRoutingConfigSchema.safeParse(invalid).success, false);
  assert.deepEqual(resolveDecisionRoutingConfig(invalid), {
    valid: true, config: { decider: "systemone", model: "jev-1.16.0" }, taskIntelligenceInvalid: true,
  });
  assert.deepEqual(resolveDecisionRoutingConfig({ ...invalid, timeoutMs: -1 }), { valid: false });
  assert.deepEqual(resolveDecisionRoutingConfig({ ...invalid, decider: "http" }), { valid: false });
});
