import test from "node:test";
import assert from "node:assert/strict";
import {
  firstDecisionModelAccountTier,
  firstAccountPreferenceTier,
  orderAccountPreferences,
  accountPreferenceRank,
} from "../../open-sse/services/combo/accountPreferences.ts";

const prefs = {
  a: "preferred", b: "preferred", d: "reserve", e: "reserve", x: "excluded",
} as const;
const entries = [
  { model: "sol", connectionId: "a" },
  { model: "sol", connectionId: "normal-sol" },
  { model: "deepseek/new", connectionId: "c" },
  { model: "reserve", connectionId: "d" },
  { model: "excluded", connectionId: "x" },
  { model: "unbound", connectionId: null },
];
const ids = (values: Array<{ connectionId?: string | null }>) => values.map(v => v.connectionId);

test("normal new model remains alongside preferred model", () => {
  assert.deepEqual(ids(firstDecisionModelAccountTier(entries, prefs)), ["a", "c"]);
});
test("reserve only after ordinary pool disappears", () => {
  assert.deepEqual(ids(firstDecisionModelAccountTier(entries.slice(3), prefs)), ["d"]);
});
test("excluded and unbound are never admitted with preferences", () => {
  assert.deepEqual(firstDecisionModelAccountTier(entries.slice(4), prefs), []);
});
test("no preferences is identity", () => {
  assert.equal(firstDecisionModelAccountTier(entries, {}), entries);
});
test("stable order and concrete account binding without mutating input", () => {
  const input = [
    { model: "new", connectionId: "c", allowedConnectionIds: ["c", "x"] },
    { model: "sol", connectionId: "b", allowedConnectionIds: ["b"] },
    { model: "sol", connectionId: "a", allowedConnectionIds: ["a"] },
  ];
  const before = structuredClone(input);
  const out = firstDecisionModelAccountTier(input, prefs);
  assert.deepEqual(ids(out), ["b", "a", "c"]);
  assert.deepEqual(out.map(x => x.allowedConnectionIds), [["b"], ["a"], ["c"]]);
  assert.deepEqual(input, before);
});
test("linear admission matches the tier policy on 1000 deterministic pools", () => {
  let seed = 123456789;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
  for (let i = 0; i < 1000; i++) {
    const pool = Array.from({ length: random(60) }, (_, j) => ({
      model: "m" + random(12),
      connectionId: ["a", "b", "c", "d", "e", "x", null, "normal"][random(8)],
      j,
    }));
    const ordered = orderAccountPreferences(pool, prefs);
    const primary = ordered.filter(c => accountPreferenceRank(c.connectionId, prefs) < 2);
    const expected = primary.length
      ? primary.filter(c => accountPreferenceRank(c.connectionId, prefs) === Math.min(
          ...primary.filter(p => p.model === c.model).map(p => accountPreferenceRank(p.connectionId, prefs))
        ))
      : firstAccountPreferenceTier(ordered, prefs);
    assert.deepEqual(firstDecisionModelAccountTier(pool, prefs), expected);
  }
});
