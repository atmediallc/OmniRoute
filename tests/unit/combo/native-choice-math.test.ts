import test from "node:test";
import assert from "node:assert/strict";
import {
  buildNativeSemanticRanking,
  nativeChoiceDiagnostics,
  validateNativeChoice,
  validatedDecisionProbabilities,
} from "../../../open-sse/services/decision/choiceMath.ts";

const menu = { economy: "cheap", advanced: "complex" };
const answer = (choice: string, probabilities: Record<string, number>, confidence = 0.1) => ({
  choice, probabilities, confidence,
});

test("native validation accepts low confidence, exact ties and bounded rounding", () => {
  for (const choice of Object.keys(menu)) {
    assert.equal(validateNativeChoice(answer(choice, { economy: 0.5, advanced: 0.5 }, 0), menu), null);
  }
  for (const p of [0.49, 0.51]) {
    const probabilities = { economy: p, advanced: p };
    assert.deepEqual(validatedDecisionProbabilities({ probabilities }, menu), probabilities);
    assert.equal(validateNativeChoice(answer("advanced", probabilities), menu), null);
  }
  assert.equal(validateNativeChoice(answer("advanced", { economy: 0.50000025, advanced: 0.49999975 }), menu), null);
  assert.equal(validateNativeChoice(answer("advanced", { economy: 0.50001, advanced: 0.49999 }), menu), "invalid_response");
});

test("invalid mass, partial menus, nonfinite values and outside choices fail closed", () => {
  for (const probabilities of [
    { economy: 0.489, advanced: 0.49 },
    { economy: 0.511, advanced: 0.51 },
    { economy: NaN, advanced: 1 },
    { economy: Infinity, advanced: 0 },
    { economy: -0.1, advanced: 1.1 },
    { economy: 1 },
    { economy: 0.5, outside: 0.5 },
    [0.5, 0.5],
  ]) {
    assert.equal(validateNativeChoice(answer("advanced", probabilities as Record<string, number>), menu), "invalid_response");
  }
  assert.equal(validateNativeChoice(answer("outside", { economy: 0.5, advanced: 0.5 }), menu), "out_of_menu");
  for (const confidence of [NaN, Infinity, -0.01, 1.01]) {
    assert.equal(validateNativeChoice(answer("advanced", { economy: 0.5, advanced: 0.5 }, confidence), menu), "invalid_response");
  }
  assert.equal(validateNativeChoice(answer("constructor", { economy: 0.5, advanced: 0.5 }), menu), "out_of_menu");
});

test("the explicit native winner owns ties and all of its routes precede alternatives", () => {
  const candidates = [
    { provider: "a", model: "economy" },
    { provider: "b", model: "advanced" },
    { provider: "c", model: "advanced" },
    { provider: "b", model: "advanced" },
    { provider: "a", model: "unlisted" },
    { provider: "d", model: "zero" },
  ];
  const probabilities = { economy: 0.5, advanced: 0.5, zero: 0 };
  const ranked = buildNativeSemanticRanking(candidates, probabilities, "advanced");
  assert.deepEqual(ranked, [candidates[1], candidates[2], candidates[0]]);
  assert.equal(candidates.length, 6);
  assert.deepEqual(buildNativeSemanticRanking(candidates, { economy: 0, advanced: 1 }, "advanced"), candidates.slice(1, 3));
});

test("margin and normalized entropy are descriptive, including a one-model menu", () => {
  assert.deepEqual(nativeChoiceDiagnostics("advanced", { advanced: 1 }), { margin: 1, entropy: 0 });
  assert.deepEqual(nativeChoiceDiagnostics("advanced", { advanced: 0.5, economy: 0.5 }), { margin: 0, entropy: 1 });
  const split = nativeChoiceDiagnostics("advanced", { advanced: 0.9, economy: 0.1 });
  assert.ok(Math.abs(split.margin - 0.8) < 1e-12);
  assert.ok(split.entropy > 0 && split.entropy < 1);
  assert.ok(nativeChoiceDiagnostics("advanced", { advanced: 0.49999975, economy: 0.50000025 }).margin < 0);
});

test("10,000 deterministic distributions preserve native winners and descending alternatives", () => {
  let seed = 123456789;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let i = 0; i < 10000; i++) {
    const n = 2 + (i % 6);
    const weights = Array.from({ length: n }, () => random() + 0.00001);
    const total = weights.reduce((sum, p) => sum + p, 0);
    const probabilities = Object.fromEntries(weights.map((p, j) => [`m${j}`, p / total]));
    const ids = Object.keys(probabilities);
    const options = Object.fromEntries(ids.map((id) => [id, id]));
    const choice = ids.reduce((best, id) => probabilities[id] > probabilities[best] ? id : best);
    assert.equal(validateNativeChoice(answer(choice, probabilities, random()), options), null);
    const candidates = ids.flatMap((model) => [{ provider: "a", model }, { provider: "b", model }]).reverse();
    const ranked = buildNativeSemanticRanking(candidates, probabilities, choice);
    assert.equal(ranked.length, 2 * n);
    assert.equal(ranked[0].model, choice);
    assert.equal(ranked[1].model, choice);
    for (let j = 1; j < ranked.length; j++) {
      assert.ok(probabilities[ranked[j - 1].model] >= probabilities[ranked[j].model]);
    }
    const diagnostics = nativeChoiceDiagnostics(choice, probabilities);
    assert.ok(Number.isFinite(diagnostics.margin) && diagnostics.margin >= 0 && diagnostics.margin <= 1);
    assert.ok(Number.isFinite(diagnostics.entropy) && diagnostics.entropy >= 0 && diagnostics.entropy <= 1);
  }
});
