import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-decision-dispatch-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { DecisionStrategyImpl, DECISION_ROUTER_FLAG } =
  await import("../../open-sse/services/autoCombo/decisionStrategy.ts");
const { getStrategy, registerStrategy } =
  await import("../../open-sse/services/autoCombo/routerStrategy.ts");
const { resetAllComboMetrics } = await import("../../open-sse/services/comboMetrics.ts");
const { scopeHandoffSessionId } = await import("../../open-sse/services/combo/handoffSessionScope.ts");
const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const handoffDb = await import("../../src/lib/db/contextHandoffs.ts");
const log = { info() {}, warn() {}, error() {}, debug() {} };

function okResponse() {
  return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function withDecisionStrategy(
  t: { after: (fn: () => void) => void },
  calls: string[]
) {
  const previous = getStrategy("decision");
  const flags = globalThis as Record<symbol, unknown>;
  const key = Symbol.for("omniroute.featureFlagResolver");
  const previousFlags = flags[key];
  flags[key] = (name: string) =>
    name === DECISION_ROUTER_FLAG || (typeof previousFlags === "function" && previousFlags(name));
  registerStrategy(
    "decision",
    new DecisionStrategyImpl({
      fallback: getStrategy("rules"),
      createDecider: () => async () => {
        calls.push("Jev");
        return {
          ok: true,
          choice: "gpt-4o-mini",
          confidence: 0.98,
          latencyMs: 1,
          probabilities: { "gpt-4o": 0.02, "gpt-4o-mini": 0.98 },
        };
      },
    })
  );
  t.after(() => {
    registerStrategy("decision", previous);
    if (previousFlags === undefined) delete flags[key];
    else flags[key] = previousFlags;
    resetAllComboMetrics();
  });
}

test.beforeEach(() => {
  resetAllComboMetrics();
  core.resetDbInstance();
});
test.beforeEach(async () => {
  await providersDb.createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "openai-primary",
    apiKey: "sk-test",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  });
});
test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function runCombo(
  name: string,
  calls: string[],
  comboConfig: Record<string, unknown>,
  extras: { context_cache_protection?: boolean; sessionId?: string; delayMs?: number } = {}
) {
  return handleComboChat({
    body: { messages: [{ role: "user", content: "Update tests" }] },
    combo: {
      name,
      strategy: "auto",
      models: ["openai/gpt-4o", "openai/gpt-4o-mini"],
      ...(extras.context_cache_protection ? { context_cache_protection: true } : {}),
      config: {
        routerStrategy: "decision",
        decision: { decider: "systemone", minConfidence: 0.5 },
        ...comboConfig,
      },
    },
    handleSingleModel: async (_body: unknown, model: string) => {
      calls.push(model);
      if (extras.delayMs) await new Promise((resolve) => setTimeout(resolve, extras.delayMs));
      return okResponse();
    },
    isModelAvailable: async () => true,
    log,
    settings: null,
    allCombos: null,
    relayOptions: extras.sessionId ? { sessionId: extras.sessionId } : null,
  });
}

test("soft session model pin cannot bypass enabled System One decision routing", async (t) => {
  const calls: string[] = [];
  await withDecisionStrategy(t, calls);
  const sessionId = "jev-soft-pin";
  handoffDb.recordSessionModelUsage(
    scopeHandoffSessionId(sessionId, null)!,
    "jev-session-pin",
    "openai/gpt-4o",
    "openai"
  );
  const response = await runCombo(
    "jev-session-pin",
    calls,
    {},
    { context_cache_protection: true, sessionId }
  );
  assert.equal(response.ok, true);
  assert.deepEqual(calls, ["Jev", "openai/gpt-4o-mini"]);
});

test("pipeline shortcut cannot bypass enabled System One decision routing", async (t) => {
  const calls: string[] = [];
  await withDecisionStrategy(t, calls);
  const response = await runCombo("jev-pipeline-bypass", calls, {
    pipeline_enabled: true,
    skip_pipeline_for_tokens_under: 0,
  });
  assert.equal(response.ok, true);
  assert.deepEqual(calls, ["Jev", "openai/gpt-4o-mini"]);
});

test("chaos multi-model dispatch cannot bypass enabled System One decision routing", async (t) => {
  const calls: string[] = [];
  await withDecisionStrategy(t, calls);
  const response = await runCombo("jev-chaos-bypass", calls, {
    chaos: { enabled: true, panelSize: 2 },
  });
  assert.equal(response.ok, true);
  assert.deepEqual(calls, ["Jev", "openai/gpt-4o-mini"]);
});

test("enabled native decision does not race another model against a slow successful Choice", async (t) => {
  const calls: string[] = [];
  await withDecisionStrategy(t, calls);
  const response = await runCombo(
    "jev-no-hedge",
    calls,
    {
      zeroLatencyOptimizationsEnabled: true,
      hedging: true,
      hedgeDelayMs: 1,
    },
    { delayMs: 40 }
  );
  assert.equal(response.ok, true);
  assert.deepEqual(calls, ["Jev", "openai/gpt-4o-mini"]);
});
