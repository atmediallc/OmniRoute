import assert from "node:assert/strict";
import test from "node:test";
import { firstAccountPreferenceTierByModel, firstAccountPreferenceTier, bindJevCandidateTarget } from "../../../open-sse/services/combo/accountPreferences.ts";

test("preferred accounts cannot suppress a different eligible model", () => {
  const pool = [
    { model: "cheap", connectionId: "a" },
    { model: "cheap", connectionId: "b" },
    { model: "premium", connectionId: "c" },
    { model: "excluded", connectionId: "d" },
  ];
  assert.deepEqual(firstAccountPreferenceTierByModel(pool, { a: "preferred", d: "excluded" }).map(x => x.connectionId), ["a", "c"]);
  assert.deepEqual(firstAccountPreferenceTierByModel(pool, {}).map(x => x.connectionId), ["a", "b", "c", "d"]);
});

test("native JEV binds only the chosen account and cannot widen key or step scopes", () => {
  const key = new Set(["a", "b"]);
  const target = { connectionId: "a", allowedConnectionIds: ["a", "c"] };
  assert.deepEqual(bindJevCandidateTarget(target, key), { connectionId: "a", allowedConnectionIds: ["a"] });
  assert.deepEqual(target.allowedConnectionIds, ["a", "c"]);
  assert.equal(bindJevCandidateTarget({ connectionId: "c" }, key), null);
  assert.equal(bindJevCandidateTarget({ connectionId: "b", allowedConnectionIds: ["a"] }, key), null);
  assert.equal(bindJevCandidateTarget({ connectionId: null }, key), null);
  assert.equal(bindJevCandidateTarget({ connectionId: null, allowedConnectionIds: ["a"] }, null), null);
  const unbound = { connectionId: null };
  assert.equal(bindJevCandidateTarget(unbound, null), unbound);
});

test("linear per-model tier selection matches the original grouped algorithm", () => {
  let seed = 7721;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  for (let iteration = 0; iteration < 200; iteration++) {
    const pool = Array.from({ length: 73 }, (_, i) => ({
      model: `m${random(13)}`,
      connectionId: random(7) ? `a${random(31)}` : null,
      order: i,
    }));
    const prefs = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [
      `a${i}`, (["preferred", "normal", "reserve", "excluded"] as const)[random(4)]
    ]));
    const reference = [...new Set(pool.map((x) => x.model))].flatMap((model) =>
      firstAccountPreferenceTier(pool.filter((x) => x.model === model), prefs));
    assert.deepEqual(firstAccountPreferenceTierByModel(pool, prefs), reference);
  }
});
