import test from "node:test";
import assert from "node:assert/strict";
import {
  collectNativeContextLimits,
  contextFit,
  withNativeContextEvidence,
} from "../../../open-sse/services/decision/nativeContextEvidence.ts";

const candidates = [
  { provider: "codex", model: "sol-medium" },
  { provider: "codex", model: "sol-medium" },
  { provider: "codex", model: "astra-high" },
  { provider: "opencode-go", model: "flash" },
  { provider: "other", model: "flash" },
];

test("context evidence uses separate input and total-window limits", () => {
  assert.equal(contextFit({ input: 8000, window: 10000 }, 8000, 2000), "fits_estimate");
  assert.equal(contextFit({ input: 8000, window: 10000 }, 8001, 0), "may_require_compaction");
  assert.equal(contextFit({ input: 9000, window: 10000 }, 8000, 2001), "may_require_compaction");
  assert.equal(contextFit({ input: 8000, window: null }, 8000), "unknown");
  assert.equal(contextFit(undefined, 8000), "unknown");
  assert.equal(contextFit({ input: null, window: 10000 }, Number.NaN), "unknown");
});

test("one lookup per distinct route; duplicate accounts and non-menu models are skipped", async () => {
  const calls: string[] = [];
  const limits = await collectNativeContextLimits(
    ["sol-medium", "flash"],
    candidates,
    { comboContextLength: 1000000 },
    {
      lookup: async ({ provider, model }, request) => {
        calls.push(provider + "/" + model);
        assert.equal(request.comboContextLength, 1000000);
        return provider === "other"
          ? { window: 128000, input: 100000 }
          : { window: 500000, input: 500000 };
      },
    }
  );
  assert.deepEqual(calls, ["codex/sol-medium", "opencode-go/flash", "other/flash"]);
  assert.deepEqual(limits.get("flash"), { window: 128000, input: 100000 });
  const descriptions = { "sol-medium": "Advanced", flash: "Economy" };
  const result = withNativeContextEvidence(descriptions, limits, 850000);
  assert.deepEqual(Object.keys(result), Object.keys(descriptions));
  assert.match(result["sol-medium"], /500000 tokens/);
  assert.match(result["sol-medium"], /may require context compaction/);
  assert.match(result.flash, /128000 tokens/);
  assert.equal(descriptions["sol-medium"], "Advanced");
});

test("metadata errors, malformed values and missing bounds do not modify the menu", async () => {
  const menu = { "sol-medium": "Advanced", "astra-high": "Strategic" };
  const result = await collectNativeContextLimits(Object.keys(menu), candidates, {}, {
    lookup: async ({ model }) => {
      if (model === "sol-medium") throw new Error("PRIVATE_METADATA");
      return { window: Number.NaN, input: -1 };
    },
  });
  assert.deepEqual(withNativeContextEvidence(menu, result, 123), menu);
});

test("late or cancelled optional lookups cannot mutate the completed projection", async () => {
  let complete: ((value: { window: number; input: number }) => void) | undefined;
  const limits = await collectNativeContextLimits(["sol-medium"], candidates, {}, {
    timeoutMs: 5,
    lookup: () => new Promise((resolve) => { complete = resolve; }),
  });
  assert.equal(limits.size, 0);
  complete?.({ window: 500000, input: 400000 });
  await Promise.resolve();
  assert.equal(limits.size, 0);
  const controller = new AbortController();
  controller.abort();
  const cancelled = await collectNativeContextLimits(["sol-medium"], candidates, {}, {
    signal: controller.signal,
    lookup: async () => { assert.fail("must not start an aborted lookup"); },
  });
  assert.equal(cancelled.size, 0);
});

test("the projection includes declared limits only, with no provider or request metadata", async () => {
  const limits = await collectNativeContextLimits(["sol-medium", "astra-high"], candidates, {}, {
    lookup: async ({ model }) => model === "sol-medium"
      ? { window: 500000, input: 450000 }
      : { window: 272000, input: 250000 },
  });
  const menu = { "sol-medium": "Advanced", "astra-high": "Strategic" };
  const result = withNativeContextEvidence(menu, limits, 300000, 10000);
  assert.match(result["sol-medium"], /fit the declared bounds/);
  assert.match(result["astra-high"], /may require context compaction/);
  assert.doesNotMatch(JSON.stringify(result), /codex|comboContextLength|account/);
});


test("shared model context is neutral if any eligible provider has no evidence", async () => {
  const limits = await collectNativeContextLimits(["flash"], candidates, {}, {
    lookup: async ({ provider }) => provider === "other" ? null : { window: 500000, input: 400000 },
  });
  assert.equal(limits.has("flash"), false);
});


test("optional context evidence arriving after a blocked event loop is not accepted", async () => {
  const limits = await collectNativeContextLimits(["sol-medium"], candidates, {}, {
    timeoutMs: 5,
    lookup: async () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      return { window: 500000, input: 400000 };
    },
  });
  assert.equal(limits.size, 0);
});
