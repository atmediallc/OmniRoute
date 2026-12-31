import assert from "node:assert/strict";
import test from "node:test";

import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";
import { getSystemPromptConfig, setSystemPromptConfig } from "../../open-sse/services/systemPrompt.ts";

const harness = await createChatPipelineHarness("task-intelligence-isolation");
const {
  buildClaudeResponse,
  buildOpenAIResponse,
  buildRequest,
  combosDb,
  handleChat,
  seedConnection,
  settingsDb,
} = harness;
const originalFetch = globalThis.fetch;
const originalFlag = process.env.COMBO_DECISION_ROUTER_ENABLED;
const originalKey = process.env.OMNIROUTE_DECISION_API_KEY;
const originalSystemPrompt = getSystemPromptConfig();

test.beforeEach(async () => {
  await harness.resetStorage();
  harness.BaseExecutor.RETRY_CONFIG.delayMs = 0;
  process.env.COMBO_DECISION_ROUTER_ENABLED = "true";
  process.env.OMNIROUTE_DECISION_API_KEY = "test-decision-key";
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemPromptConfig(originalSystemPrompt);
  if (originalFlag === undefined) delete process.env.COMBO_DECISION_ROUTER_ENABLED;
  else process.env.COMBO_DECISION_ROUTER_ENABLED = originalFlag;
  if (originalKey === undefined) delete process.env.OMNIROUTE_DECISION_API_KEY;
  else process.env.OMNIROUTE_DECISION_API_KEY = originalKey;
});

test.after(async () => {
  await harness.cleanup();
});

test("auxiliary task intelligence failures cannot disable or cool a provider connection", async () => {
  const classifier = await seedConnection("openai");
  await seedConnection("claude");
  await combosDb.createCombo({
    name: "jev-task-intelligence-isolation",
    strategy: "auto",
    models: ["claude/claude-sonnet-4-6", "claude/claude-sonnet-5-6"],
    config: {
      maxRetries: 0,
      retryDelayMs: 0,
      routerStrategy: "decision",
      decision: {
        decider: "systemone",
        minConfidence: 0.5,
        taskIntelligence: {
          mode: "semantic",
          model: "openai/gpt-4o-mini",
          timeoutMs: 2000,
        },
      },
      noLog: true,
    },
  });
  await settingsDb.updateSettings({});

  let classifierCalls = 0;
  let primaryCalls = 0;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes("api.typesafe.ai")) {
      return Response.json({
        answers: {
          route: {
            type: "choice",
            choice: "claude-sonnet-4-6",
            probabilities: { "claude-sonnet-4-6": 1 },
            confidence: 0.98,
          },
        },
        usage: { input_tokens: 10, output_tokens: 2 },
      });
    }
    if (target.includes("api.openai.com")) {
      classifierCalls += 1;
      return Response.json(
        { error: { message: "this account is deactivated" } },
        { status: 403 }
      );
    }
    if (target.includes("api.anthropic.com")) {
      primaryCalls += 1;
      return buildClaudeResponse("answer");
    }
    throw new Error(`unexpected fetch ${target} ${String(init?.body ?? "").slice(0, 200)}`);
  };

  const response = await handleChat(
    buildRequest({
      body: {
        model: "jev-task-intelligence-isolation",
        stream: false,
        messages: [{ role: "user", content: "debug failing test" }],
      },
    })
  );
  await response.text();

  assert.equal(response.status, 200);
  assert.equal(classifierCalls, 1, "auxiliary classifier ran");
  assert.equal(primaryCalls, 1, "primary Jev target served the request");

  const row = harness.core
    .getDbInstance()
    .prepare(
      "SELECT is_active, test_status, rate_limited_until FROM provider_connections WHERE id = ?"
    )
    .get(classifier.id) as
    | { is_active: number; test_status: string; rate_limited_until: string | null }
    | undefined;
  assert.equal(row?.is_active, 1, "connection stays active");
  assert.equal(row?.test_status, "active", "classification does not ban the connection");
  assert.equal(row?.rate_limited_until, null, "classification does not cool the connection");
});

test("an active classifier account with unreadable quota telemetry is not silently skipped", async () => {
  const classifier = await seedConnection("claude");
  await seedConnection("openai");
  await combosDb.createCombo({
    name: "jev-task-intelligence-unreadable-quota",
    strategy: "auto",
    models: ["openai/gpt-4o-mini", "openai/gpt-4o"],
    config: {
      maxRetries: 0,
      retryDelayMs: 0,
      routerStrategy: "decision",
      decision: {
        decider: "systemone",
        minConfidence: 0.5,
        taskIntelligence: {
          mode: "semantic",
          model: "claude/claude-sonnet-4-6",
          timeoutMs: 2000,
        },
      },
      noLog: true,
    },
  });
  await settingsDb.updateSettings({});

  let classifierCalls = 0;
  let primaryCalls = 0;
  let jevInstructions = "";
  let classifierPayload = "";
  let primaryPayload = "";
  const sentinel = "GLOBAL_EXECUTION_PROMPT_SENTINEL";
  setSystemPromptConfig({ enabled: true, prefixPrompt: sentinel, suffixPrompt: "" });
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes("api.typesafe.ai")) {
      const decisionRequest = JSON.parse(String(init?.body ?? "{}"));
      jevInstructions = decisionRequest.questions?.route?.instructions ?? "";
      return Response.json({
        answers: {
          route: {
            type: "choice",
            choice: "gpt-4o",
            probabilities: { "gpt-4o": 1 },
            confidence: 0.95,
          },
        },
        usage: { input_tokens: 10, output_tokens: 2 },
      });
    }
    if (target.includes("api.anthropic.com")) {
      classifierCalls += 1;
      classifierPayload = String(init?.body ?? "");
      return buildClaudeResponse(
        JSON.stringify({
          phase: "debugging",
          complexity: "medium",
          nextAction: "testing",
          confidence: 0.9,
        })
      );
    }
    if (target.includes("api.openai.com")) {
      primaryCalls += 1;
      primaryPayload = String(init?.body ?? "");
      return buildOpenAIResponse("answer", "gpt-4o");
    }
    throw new Error(`unexpected fetch ${target}`);
  };

  const response = await handleChat(
    buildRequest({
      body: {
        model: "jev-task-intelligence-unreadable-quota",
        stream: false,
        messages: [{ role: "user", content: "debug failing test" }],
      },
    })
  );
  await response.text();

  assert.equal(response.status, 200);
  assert.equal(classifierCalls, 1, "explicit classifier runs despite unreadable quota telemetry");
  assert.doesNotMatch(classifierPayload, /GLOBAL_EXECUTION_PROMPT_SENTINEL/);
  assert.match(primaryPayload, /GLOBAL_EXECUTION_PROMPT_SENTINEL/);
  assert.match(jevInstructions, /Auxiliary estimated complexity: medium/);
  assert.match(jevInstructions, /Auxiliary hypothesis about next work: testing/);
  assert.equal(primaryCalls, 1, "Jev target still serves the request");
  const row = harness.core
    .getDbInstance()
    .prepare("SELECT is_active, test_status FROM provider_connections WHERE id = ?")
    .get(classifier.id) as { is_active: number; test_status: string } | undefined;
  assert.equal(row?.is_active, 1);
  assert.equal(row?.test_status, "active");
});
