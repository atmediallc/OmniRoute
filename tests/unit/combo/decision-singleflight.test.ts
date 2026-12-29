import test from "node:test";
import assert from "node:assert/strict";
import { DecisionSingleFlight } from "../../../open-sse/services/decision/singleFlight.ts";
import { decisionFailure } from "../../../open-sse/services/decision/types.ts";

test("aborting one waiter does not cancel another; completion clears the flight", async () => {
  const flights = new DecisionSingleFlight();
  const caller = new AbortController();
  let calls = 0;
  let finish: () => void = () => {};
  const execute = async (signal: AbortSignal) => {
    calls++;
    await new Promise<void>((resolve) => { finish = resolve; });
    return signal.aborted
      ? decisionFailure("refused")
      : { ok: true as const, choice: "m", confidence: 1, probabilities: { m: 1 }, latencyMs: 1 };
  };
  const first = flights.run("same", caller.signal, 1000, execute);
  const second = flights.run("same", undefined, 1000, execute);
  await Promise.resolve();
  caller.abort();
  assert.equal((await first).result.ok, false);
  finish();
  const shared = await second;
  assert.equal(shared.joined, true);
  assert.equal(shared.result.ok, true);
  assert.equal(calls, 1);
  assert.equal((await flights.run("same", undefined, 1000, async () => decisionFailure("timeout"))).joined, false);
});

test("capacity and timeout are bounded", async () => {
  const flights = new DecisionSingleFlight(1);
  const first = flights.run("one", undefined, 10, () => new Promise(() => {}));
  const busy = await flights.run("two", undefined, 10, async () => decisionFailure("timeout"));
  assert.deepEqual(busy.result, decisionFailure("cooldown"));
  assert.deepEqual((await first).result, decisionFailure("timeout"));
});


test("last waiter aborts its producer; later calls can start a new flight", async () => {
  const flights = new DecisionSingleFlight();
  const caller = new AbortController();
  let upstream: AbortSignal | undefined;
  const first = flights.run("same", caller.signal, 100, async (signal) => {
    upstream = signal;
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    return decisionFailure("refused");
  });
  await Promise.resolve();
  caller.abort();
  await first;
  assert.equal(upstream?.aborted, true);
  const later = await flights.run("same", undefined, 100, async () => decisionFailure("timeout"));
  assert.equal(later.joined, false);
});

test("unique request symbols enforce deadlines without coalescing native decisions", async () => {
  const flights = new DecisionSingleFlight();
  let calls = 0;
  const execute = async () => {
    calls++;
    return decisionFailure("timeout");
  };
  const results = await Promise.all([
    flights.run(Symbol(), undefined, 1000, execute),
    flights.run(Symbol(), undefined, 1000, execute),
  ]);
  assert.equal(calls, 2);
  assert.ok(results.every((entry) => !entry.joined));
  assert.deepEqual(
    (await flights.run(Symbol(), undefined, 10, () => new Promise(() => {}))).result,
    decisionFailure("timeout")
  );
});

test("pre-aborted native request never starts its producer; thrown producer is contained", async () => {
  const flights = new DecisionSingleFlight();
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const aborted = await flights.run(Symbol(), controller.signal, 100, async () => {
    calls++;
    return decisionFailure("timeout");
  });
  assert.equal(calls, 0);
  assert.deepEqual(aborted.result, decisionFailure("refused"));
  const failed = await flights.run(Symbol(), undefined, 100, async () => {
    throw new Error("PRIVATE CREDENTIAL ERROR");
  });
  assert.deepEqual(failed.result, decisionFailure("network_error"));
});
