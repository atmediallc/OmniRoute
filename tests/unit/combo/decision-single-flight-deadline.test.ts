import test from "node:test";
import assert from "node:assert/strict";
import { DecisionSingleFlight } from "../../../open-sse/services/decision/singleFlight.ts";
import { DECISION_DEADLINE_EXPIRED } from "../../../open-sse/services/decision/config.ts";
import type { DecisionChoiceResult } from "../../../open-sse/services/decision/types.ts";

const answer: DecisionChoiceResult = {
  ok: true, choice: "m", confidence: 1, probabilities: { m: 1 }, latencyMs: 0,
};

test("late decision cannot win just because a timer was delayed", async () => {
  let now = 0;
  const flights = new DecisionSingleFlight(128, () => now);
  let signal: AbortSignal | undefined;
  const result = await flights.run("m", undefined, 1000, async (upstream) => {
    signal = upstream;
    // Simulate completion after the monotonic deadline, before the wall timer runs.
    now = 1001;
    return answer;
  });
  assert.deepEqual(result.result, { ok: false, reason: "timeout" });
  assert.equal(signal?.reason, DECISION_DEADLINE_EXPIRED);
  assert.deepEqual((await flights.run("m", undefined, 100, async () => answer)).result, answer);
});

test("joined caller cancellation never discards the other caller's timely result", async () => {
  const flights = new DecisionSingleFlight();
  const controller = new AbortController();
  let release!: (result: DecisionChoiceResult) => void;
  const first = flights.run("m", undefined, 200, () =>
    new Promise(resolve => { release = resolve; }));
  const second = flights.run("m", controller.signal, 200, async () => {
    assert.fail("joined caller must not execute");
  });
  await Promise.resolve();
  controller.abort();
  release(answer);
  assert.deepEqual((await first).result, answer);
  const cancelled = await second;
  assert.equal(cancelled.joined, true);
  assert.deepEqual(cancelled.result, { ok: false, reason: "refused" });
});

test("expired flight never starts an upstream operation", async () => {
  let now = 0;
  const flights = new DecisionSingleFlight(128, () => now);
  const pending = flights.run("m", undefined, 1000, async () => {
    assert.fail("expired flight must not execute");
  });
  now = 1001;
  assert.deepEqual((await pending).result, { ok: false, reason: "timeout" });
});
