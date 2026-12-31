import test from "node:test";
import assert from "node:assert/strict";
import { selectNativeMenu } from "../../../open-sse/services/decision/candidateMenu.ts";

test("under limit keeps all distinct models in order", () => {
  const pool = [{ model: "a" }, { model: "a" }, { model: "b" }];
  assert.deepEqual(selectNativeMenu(pool, 3, {}), ["a", "b"]);
});

test("overflow retains economic and strategic roles without selecting the winner", () => {
  const pool = ["a", "b", "c", "cheap", "architect"].map(model => ({ model }));
  assert.deepEqual(selectNativeMenu(pool, 2, {
    economyModel: "cheap", strategicModel: "architect",
  }), ["cheap", "architect"]);
});

test("overflow never adds unconfigured models and diversifies providers", () => {
  const pool = [
    { model: "a", provider: "p" },
    { model: "b", provider: "p" },
    { model: "c", provider: "q" },
    { model: "d", provider: "r" },
  ];
  assert.deepEqual(selectNativeMenu(pool, 2, { economyModel: "missing" }), ["a", "c"]);
});

test("known cheap rate wins a representative slot, unknown is not free", () => {
  const pool = [
    { model: "unknown", provider: "p", pricingSource: "unknown" as const, costPer1MTokens: 0 },
    { model: "normal", provider: "q", pricingSource: "catalog" as const, costPer1MTokens: 4 },
    { model: "cheap", provider: "q", pricingSource: "catalog" as const, costPer1MTokens: 1 },
  ];
  assert.deepEqual(selectNativeMenu(pool, 2, {}), ["unknown", "cheap"]);
});

test("multi-role configuration and duplicate accounts stay bounded and stable", () => {
  const pool = [
    { model: "ordinary", provider: "p" },
    { model: "cheap", provider: "p" },
    { model: "cheap", provider: "q" },
    { model: "strong", provider: "q" },
    { model: "cheap2", provider: "r" },
  ];
  const preferences = { modelRoles: { cheap: "economy", cheap2: "economy", strong: "strategic" } };
  const result = selectNativeMenu(pool, 3, preferences);
  assert.deepEqual(result, ["cheap", "strong", "cheap2"]);
  assert.deepEqual(selectNativeMenu(pool, 3, preferences), result);
});

test("provider diversity considers every route of a shared model", () => {
  const pool = [
    { model: "shared", provider: "a" },
    { model: "shared", provider: "b" },
    { model: "duplicate-provider", provider: "b" },
    { model: "diverse", provider: "c" },
  ];
  assert.deepEqual(selectNativeMenu(pool, 2, { economyModel: "shared" }), ["shared", "diverse"]);
});

test("overflow preserves membership, uniqueness and order over deterministic pools", () => {
  for (let n = 2; n <= 200; n++) {
    const pool = Array.from({ length: n * 3 }, (_, i) => ({
      model: `model-${i % n}`, provider: `provider-${i % 7}`,
      pricingSource: "catalog" as const, costPer1MTokens: i % 11,
    }));
    const ids = [...new Set(pool.map(c => c.model))];
    const limit = Math.min(50, Math.max(2, n % 51));
    const result = selectNativeMenu(pool, limit, { economyModel: ids[n - 1], strategicModel: ids[n - 2] });
    assert.equal(result.length, Math.min(n, limit));
    assert.equal(new Set(result).size, result.length);
    assert.deepEqual(result, ids.filter(id => result.includes(id)));
    assert.ok(result.includes(ids[n - 1]));
    assert.ok(result.includes(ids[n - 2]));
  }
});
