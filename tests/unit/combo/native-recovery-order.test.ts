import test from "node:test";
import assert from "node:assert/strict";
import { restoreNativeRecoveryOrder } from "../../../open-sse/services/decision/nativeRecoveryOrder.ts";

const route = (executionKey: string, model: string) => ({ executionKey, model });
const chosen = route("a1", "chosen");
const second = route("b1", "second");
const otherSecond = route("b2", "second");
const third = route("c1", "third");
const unranked = route("d1", "unranked");
const reserve = route("r1", "chosen");
const primary = new Set(["a1", "b1", "b2", "c1", "d1"]);
const models = ["chosen", "second", "third"];
const restore = (targets: typeof chosen[]) => restoreNativeRecoveryOrder(targets, primary, models, (t) => t.model);

test("a surviving Jev winner precedes local order, preserving same-model account order", () => {
  const input = [third, otherSecond, chosen, reserve, second];
  const result = restore(input);
  assert.equal(result.rankedHead, true);
  assert.equal(result.targets[0], chosen);
  assert.deepEqual(result.targets.filter((t) => t.model === "second"), [otherSecond, second]);
  assert.deepEqual(input, [third, otherSecond, chosen, reserve, second]);
});

test("when the winner is absent, the next ranked eligible model wins, not an unranked route", () => {
  const result = restore([unranked, reserve, third, second]);
  assert.equal(result.rankedHead, true);
  assert.equal(result.targets[0], second);
  assert.ok(!result.targets.includes(chosen));
  assert.equal(result.targets.length, 4);
});

test("no positive-ranked primary remains: operational fallback order is unchanged", () => {
  const input = [unranked, reserve];
  const result = restore(input);
  assert.equal(result.rankedHead, false);
  assert.equal(result.targets, input);
});

test("exhaustive surviving subsets and permutations never introduce or duplicate targets", () => {
  const pool = [chosen, second, otherSecond, third, unranked, reserve];
  let evaluated = 0;
  const visit = (prefix: typeof pool, remaining: typeof pool) => {
    const result = restore(prefix);
    assert.equal(result.targets.length, prefix.length);
    assert.deepEqual(new Set(result.targets), new Set(prefix));
    const ranked = prefix.filter((t) => primary.has(t.executionKey) && models.includes(t.model));
    assert.equal(result.rankedHead, ranked.length > 0);
    if (ranked.length) {
      const best = Math.min(...ranked.map((t) => models.indexOf(t.model)));
      assert.equal(result.targets[0].model, models[best]);
      assert.ok(primary.has(result.targets[0].executionKey));
      const actual = result.targets.filter((t) => primary.has(t.executionKey) && models.includes(t.model));
      assert.deepEqual(actual, [...ranked].sort((a, b) => models.indexOf(a.model) - models.indexOf(b.model)));
    } else assert.equal(result.targets, prefix);
    evaluated++;
    for (const item of remaining) visit([...prefix, item], remaining.filter((t) => t !== item));
  };
  visit([], pool);
  assert.equal(evaluated, 1957);
});
