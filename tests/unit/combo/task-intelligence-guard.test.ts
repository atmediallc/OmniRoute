import test from "node:test";
import assert from "node:assert/strict";
import { TaskIntelligenceGuard } from "../../../open-sse/services/decision/taskIntelligenceGuard.ts";

test("auxiliary guard has bounded exponential backoff and resets after success", () => {
  let now = 0;
  const guard = new TaskIntelligenceGuard(() => now);
  for (const delay of [30_000, 60_000, 120_000, 120_000]) {
    const release = guard.acquire("scope");
    assert.equal(typeof release, "function");
    if (typeof release !== "function") throw Error("expected lease");
    assert.equal(guard.acquire("scope"), "busy");
    release("timeout");
    now += delay - 1;
    assert.equal(guard.acquire("scope"), "backoff");
    now++;
  }
  const recovered = guard.acquire("scope");
  if (typeof recovered !== "function") throw Error("expected recovery lease");
  recovered("classified");
  const cancelled = guard.acquire("scope");
  if (typeof cancelled !== "function") throw Error("expected lease");
  cancelled("cancelled");
  const retry = guard.acquire("scope");
  if (typeof retry !== "function") throw Error("cancellation must not cause backoff");
  retry("abstained");
  now += 30_000;
  assert.equal(typeof guard.acquire("scope"), "function");
});

test("active leases are never evicted and logical concurrency is bounded", () => {
  const guard = new TaskIntelligenceGuard(() => 0);
  const old = guard.acquire("scope");
  if (typeof old !== "function") throw Error("expected lease");
  for (let i = 0; i < 512; i++) {
    const release = guard.acquire("completed-" + i);
    if (typeof release !== "function") throw Error("expected lease");
    release("classified");
  }
  assert.equal(guard.acquire("scope"), "busy");
  const leases = Array.from({ length: 7 }, (_, i) => guard.acquire("active-" + i));
  assert.ok(leases.every((lease) => typeof lease === "function"));
  assert.equal(guard.acquire("overflow"), "capacity");
  old("classified");
  const replacement = guard.acquire("scope");
  if (typeof replacement !== "function") throw Error("expected replacement");
  old("timeout");
  assert.equal(guard.acquire("scope"), "busy");
  replacement("classified");
  assert.equal(typeof guard.acquire("overflow"), "function");
});


test("valid abstention uses a fixed cooldown rather than escalating transport failure backoff", () => {
  let now = 0;
  const guard = new TaskIntelligenceGuard(() => now);
  for (const reason of ["no_new_evidence", "low_confidence", "no_new_evidence"] as const) {
    const release = guard.acquire("scope");
    if (typeof release !== "function") throw Error("expected lease");
    release("abstained", reason);
    now += 29_999;
    assert.equal(guard.acquire("scope"), "backoff");
    now++;
  }
  const invalid = guard.acquire("scope");
  if (typeof invalid !== "function") throw Error("expected lease");
  invalid("abstained", "invalid_response");
  now += 30_000;
  const timeout = guard.acquire("scope");
  if (typeof timeout !== "function") throw Error("expected lease");
  timeout("timeout");
  now += 30_000;
  assert.equal(guard.acquire("scope"), "backoff");
});
