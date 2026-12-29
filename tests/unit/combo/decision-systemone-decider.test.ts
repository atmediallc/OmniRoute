/**
 * Decision routing, step 4: the TypeSafe System One decider and the credential rules.
 * A credential is only a reference to a stored connection (inside the API key's
 * allowlist, the jevAsk pattern) or an environment variable — never a key in combo config.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  DECISION_API_KEY_ENV,
  resolveDecisionApiKey,
} from "../../../open-sse/services/decision/credentials.ts";
import { createSystemOneDecider } from "../../../open-sse/services/decision/systemOneDecider.ts";
import type { EvaluateSystemOneChoiceOptions } from "../../../open-sse/services/typesafe/systemOne.ts";

type Lookup = (provider: string, allowlist: string[] | null) => Promise<unknown>;

function lookupRecorder(apiKey: string | null) {
  const calls: Array<[string, string[] | null]> = [];
  const lookup: Lookup = async (provider, allowlist) => {
    calls.push([provider, allowlist]);
    return apiKey ? { apiKey, connectionId: allowlist?.[0] ?? "auto" } : null;
  };
  return { calls, lookup };
}

const request = {
  state: "write a sorting function",
  options: { cheap: "Model cheap", capable: "Model capable" },
};

test("credential: a connection outside the API key allowlist is refused without a lookup", async () => {
  const { calls, lookup } = lookupRecorder("ts_key");
  const key = await resolveDecisionApiKey(
    { provider: "typesafe", connectionId: "conn-b", apiKeyAllowedConnections: ["conn-a"] },
    { getCredentials: lookup, env: { [DECISION_API_KEY_ENV]: "env-key" } }
  );
  assert.equal(key, null, "an out-of-scope connection must not fall back to the env key");
  assert.equal(calls.length, 0);
});

test("credential: a referenced connection is read alone; no reference uses the allowlist", async () => {
  const pinned = lookupRecorder("ts_pinned");
  assert.equal(
    await resolveDecisionApiKey(
      { provider: "typesafe", connectionId: "conn-a", apiKeyAllowedConnections: ["conn-a"] },
      { getCredentials: pinned.lookup, env: {} }
    ),
    "ts_pinned"
  );
  assert.deepEqual(pinned.calls, [["typesafe", ["conn-a"]]]);

  const scoped = lookupRecorder("ts_any");
  assert.equal(
    await resolveDecisionApiKey(
      { provider: "typesafe", apiKeyAllowedConnections: ["conn-a", "conn-c"] },
      { getCredentials: scoped.lookup, env: {} }
    ),
    "ts_any"
  );
  assert.deepEqual(scoped.calls, [["typesafe", ["conn-a", "conn-c"]]]);
});

test("credential: the env variable is the fallback; nothing at all is null", async () => {
  const none = lookupRecorder(null);
  assert.equal(
    await resolveDecisionApiKey(
      { provider: "typesafe" },
      { getCredentials: none.lookup, env: { [DECISION_API_KEY_ENV]: "  env-key " } }
    ),
    "env-key"
  );
  assert.equal(
    await resolveDecisionApiKey({ provider: "typesafe" }, { getCredentials: none.lookup, env: {} }),
    null
  );
});

test("credential: a connection of an unknown provider is resolved through the store", async () => {
  const { calls, lookup } = lookupRecorder("sk-openai-compatible");
  const key = await resolveDecisionApiKey(
    { connectionId: "conn-x" },
    {
      getCredentials: lookup,
      getConnectionProvider: async (id) => (id === "conn-x" ? "openai-compatible-x" : null),
      env: {},
    }
  );
  assert.equal(key, "sk-openai-compatible");
  assert.deepEqual(calls, [["openai-compatible-x", ["conn-x"]]]);
  assert.equal(
    await resolveDecisionApiKey(
      { connectionId: "missing" },
      { getCredentials: lookup, getConnectionProvider: async () => null, env: {} }
    ),
    null
  );
});

test("systemone decider: no credential means no call", async () => {
  let evaluated = 0;
  const decide = createSystemOneDecider({
    timeoutMs: 2000,
    resolveApiKey: async () => null,
    evaluate: async () => {
      evaluated += 1;
      throw new Error("must not be called");
    },
  });
  const result = await decide(request);
  assert.equal(evaluated, 0);
  assert.deepEqual(result, { ok: false, reason: "missing_credential" });
});

test("systemone decider: asks the base client with the menu, model and timeout", async () => {
  let seen: EvaluateSystemOneChoiceOptions | undefined;
  const decide = createSystemOneDecider({
    model: "jev-custom",
    timeoutMs: 1500,
    resolveApiKey: async () => "ts_key",
    evaluate: async (options) => {
      seen = options;
      return {
        ok: true,
        choice: "capable",
        probabilities: { cheap: 0.2, capable: 0.8 },
        confidence: 0.8,
        model: "jev-1.13.0",
        inputTokens: 10,
        outputTokens: 2,
      };
    },
  });
  const result = await decide({ ...request, instructions: "pick" });
  assert.equal(seen?.apiKey, "ts_key");
  assert.equal(seen?.model, "jev-custom");
  assert.equal(seen?.timeoutMs, 1500);
  assert.equal(seen?.state, request.state);
  assert.equal(seen?.instructions, "pick");
  assert.deepEqual(seen?.criteria, request.options);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.choice, "capable");
  assert.equal(result.confidence, 0.8);
  assert.equal(result.backendModel, "jev-1.13.0");
});

test("systemone decider: client failures keep their log-safe reason and status", async () => {
  const decide = createSystemOneDecider({
    timeoutMs: 2000,
    resolveApiKey: async () => "ts_key",
    evaluate: async () => ({
      ok: false,
      reason: "http_error",
      status: 503,
      detail: "System One returned HTTP 503",
    }),
  });
  assert.deepEqual(await decide(request), { ok: false, reason: "http_error", status: 503 });
  const missing = createSystemOneDecider({
    timeoutMs: 2000,
    resolveApiKey: async () => "ts_key",
    evaluate: async () => ({ ok: false, reason: "missing_api_key", status: null, detail: "x" }),
  });
  assert.deepEqual(await missing(request), { ok: false, reason: "missing_credential" });
});

test("systemone decider: cancellation during credential lookup prevents a paid call", async () => {
  const controller = new AbortController();
  let release!: (value: string) => void;
  let evaluated = 0;
  const decide = createSystemOneDecider({
    timeoutMs: 1000,
    resolveApiKey: () => new Promise((resolve) => { release = resolve; }),
    evaluate: async () => {
      evaluated++;
      throw new Error("must not evaluate after cancellation");
    },
  });
  const pending = decide({ ...request, signal: controller.signal });
  controller.abort();
  release("ts_key");
  assert.deepEqual(await pending, { ok: false, reason: "refused" });
  assert.equal(evaluated, 0);
});

test("native cooldown is scoped to the actual credential and expires on a deterministic clock", async () => {
  const { createDecisionCooldown } = await import("../../../open-sse/services/decision/config.ts");
  let time = 1000;
  const cooldown = createDecisionCooldown(() => time);
  let key = "account-a";
  let calls = 0;
  const decide = createSystemOneDecider({
    timeoutMs: 1000, now: () => time, cooldown, resolveApiKey: async () => key,
    evaluate: async () => {
      calls++;
      return { ok: false, reason: "http_error", status: 401, detail: "PRIVATE" };
    },
  });
  assert.deepEqual(await decide(request), { ok: false, reason: "http_error", status: 401 });
  assert.deepEqual(await decide(request), { ok: false, reason: "cooldown" });
  key = "account-b";
  await decide(request);
  assert.equal(calls, 2);
  key = "account-a";
  time += 299_999;
  assert.equal((await decide(request)).ok, false);
  assert.equal(calls, 2);
  time++;
  await decide(request);
  assert.equal(calls, 3);
});

test("native rate-limit cooldown respects bounded Retry-After without retaining response content", async () => {
  let time = 0;
  let calls = 0;
  const decide = createSystemOneDecider({
    timeoutMs: 1000, now: () => time, resolveApiKey: async () => "rate-key",
    evaluate: async () => {
      calls++;
      return { ok: false, reason: "http_error", status: 429, retryAfterMs: 90_000, detail: "PRIVATE" };
    },
  });
  assert.deepEqual(await decide(request), { ok: false, reason: "http_error", status: 429 });
  time = 89_999;
  assert.deepEqual(await decide(request), { ok: false, reason: "cooldown" });
  time = 90_000;
  await decide(request);
  assert.equal(calls, 2);
});

test("native flight deadline backs off a stalled upstream, not a cancelled caller", async () => {
  const { DecisionSingleFlight } = await import("../../../open-sse/services/decision/singleFlight.ts");
  let time = 0;
  let calls = 0;
  const decide = createSystemOneDecider({
    timeoutMs: 1000,
    now: () => time,
    resolveApiKey: async () => "deadline-key",
    evaluate: async ({ signal }) => {
      calls++;
      if (calls === 1) {
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      }
      return { ok: false, reason: "invalid_response", status: null, detail: "private" };
    },
  });
  const flights = new DecisionSingleFlight();
  const first = await flights.run(Symbol(), undefined, 20, (signal) => decide({ ...request, signal }));
  assert.deepEqual(first.result, { ok: false, reason: "timeout" });
  assert.deepEqual(await decide(request), { ok: false, reason: "cooldown" });
  assert.equal(calls, 1);
  time = 30_000;
  await decide(request);
  assert.equal(calls, 2);

  const controller = new AbortController();
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  let cancelledCalls = 0;
  const cancellable = createSystemOneDecider({
    timeoutMs: 1000,
    resolveApiKey: async () => "caller-key",
    evaluate: async ({ signal }) => {
      cancelledCalls++;
      if (cancelledCalls === 1) {
        started();
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      }
      return { ok: false, reason: "invalid_response", status: null, detail: "private" };
    },
  });
  const pending = flights.run(Symbol(), controller.signal, 1000, (signal) => cancellable({ ...request, signal }));
  await entered;
  controller.abort();
  assert.deepEqual((await pending).result, { ok: false, reason: "refused" });
  await cancellable(request);
  assert.equal(cancelledCalls, 2);
});
