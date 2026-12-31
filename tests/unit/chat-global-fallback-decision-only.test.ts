import assert from "node:assert/strict";
import test from "node:test";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("global-fallback-decision-only");
const { buildClaudeResponse, buildRequest, combosDb, handleChat, seedConnection, settingsDb } =
  harness;
const originalFetch = globalThis.fetch;
const originalFlag = process.env.COMBO_DECISION_ROUTER_ENABLED;
const originalKey = process.env.OMNIROUTE_DECISION_API_KEY;

test.beforeEach(async () => {
  await harness.resetStorage();
  harness.BaseExecutor.RETRY_CONFIG.delayMs = 0;
  process.env.COMBO_DECISION_ROUTER_ENABLED = "true";
  process.env.OMNIROUTE_DECISION_API_KEY = "test-decision-key";
});
test.afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalFlag === undefined) delete process.env.COMBO_DECISION_ROUTER_ENABLED;
  else process.env.COMBO_DECISION_ROUTER_ENABLED = originalFlag;
  if (originalKey === undefined) delete process.env.OMNIROUTE_DECISION_API_KEY;
  else process.env.OMNIROUTE_DECISION_API_KEY = originalKey;
});
test.after(async () => {
  await harness.cleanup();
});

async function runGlobalFallback(decisionOnlyModels?: string[], routerStrategy = "decision") {
  await seedConnection("openai");
  await seedConnection("claude");
  const model = `jev-global-${decisionOnlyModels ? "protected" : "ordinary"}`;
  await combosDb.createCombo({
    name: model,
    strategy: "auto",
    models: ["openai/gpt-4.1"],
    config: {
      maxRetries: 0,
      retryDelayMs: 0,
      routerStrategy,
      decision: {
        decider: "systemone",
        minConfidence: 0.5,
        ...(decisionOnlyModels ? { decisionOnlyModels } : {}),
      },
    },
  });
  await settingsDb.updateSettings({ globalFallbackModel: "claude/claude-sonnet-4.6" });
  const attempts: string[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("api.typesafe.ai")) {
      return Response.json({
        answers: {
          route: {
            type: "choice",
            choice: "gpt-4.1",
            probabilities: { "gpt-4.1": 1 },
            confidence: 0.98,
          },
        },
        usage: { input_tokens: 10, output_tokens: 2 },
      });
    }
    const target = JSON.parse(String(init?.body)).model;
    attempts.push(target);
    if (target === "claude-sonnet-4.6") return buildClaudeResponse("Fallback answered");
    return Response.json(
      { error: { message: "Endpoint unavailable", type: "server_error" } },
      { status: 503 }
    );
  };
  const response = await handleChat(
    buildRequest({ body: { model, stream: false, messages: [{ role: "user", content: "fix typo" }] } })
  );
  return { attempts, response };
}

test("global fallback cannot execute a decision-only model of the active Jev combo", async () => {
  const { attempts, response } = await runGlobalFallback(["claude-sonnet-4.6"]);
  assert.deepEqual(attempts, ["gpt-4.1"]);
  assert.equal(response.status, 503);
});

test("native Jev cannot escape Steps through ordinary global fallback", async () => {
  const { attempts, response } = await runGlobalFallback();
  assert.deepEqual(attempts, ["gpt-4.1"]);
  assert.equal(response.status, 503);
});

test("global fallback remains available to other routers", async () => {
  const { attempts, response } = await runGlobalFallback(undefined, "rules");
  assert.deepEqual(attempts, ["gpt-4.1", "claude-sonnet-4.6"]);
  assert.equal(response.status, 200);
});
