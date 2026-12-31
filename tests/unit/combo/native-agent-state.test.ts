import test from "node:test";
import assert from "node:assert/strict";
import { buildNativeAgentState } from "../../../open-sse/services/decision/nativeAgentState.ts";
import { extractDecisionUserTurn } from "../../../open-sse/services/decision/menu.ts";
import { analyzeTaskPhase } from "../../../open-sse/services/decision/taskPhase.ts";
import { preferAvailableNativeRoutes, withNativeOperationalEvidence } from "../../../open-sse/services/decision/nativeOperationalEvidence.ts";
import type { ProviderCandidate } from "../../../open-sse/services/autoCombo/scoring.ts";

test("native Jev receives recent progress, not raw output, reasoning or credentials", () => {
  const body = { messages: [
    { role: "system", content: "SYSTEM_PRIVATE" },
    { role: "user", content: "Audit and repair the repository" },
    { role: "assistant", channel: "analysis", content: "HIDDEN_REASONING_PRIVATE" },
    { role: "assistant", content: [
      { type: "thinking", thinking: "HIDDEN_REASONING_PRIVATE" },
      { type: "text", text: "I finished the edit and will run the unit tests." },
      { type: "tool_use", name: "Bash", input: { command: "PRIVATE_COMMAND" } },
    ] },
    { role: "assistant", content: "api_key=PRIVATE_CREDENTIAL" },
    { role: "user", content: [{ type: "tool_result", is_error: true, content: "AssertionError PRIVATE_OUTPUT" }] },
  ] };
  const turn = extractDecisionUserTurn(body)!;
  const state = buildNativeAgentState(body, turn, analyzeTaskPhase(body, turn, true));
  assert.match(state, /Audit and repair the repository/);
  assert.match(state, /I finished the edit and will run the unit tests/);
  assert.match(state, /test_failure/);
  assert.doesNotMatch(state, /PRIVATE|Bash|AssertionError/);
  assert.equal(JSON.parse(state).agentEvidence.latestToolBatch.reportedErrors, 1);
});

test("new human boundary is never contaminated by preceding agent work", () => {
  const body = { messages: [
    { role: "user", content: "Old goal" },
    { role: "assistant", content: "Old progress" },
    { role: "user", content: "New goal" },
  ] };
  const turn = extractDecisionUserTurn(body)!;
  assert.equal(buildNativeAgentState(body, turn), "New goal");
});

test("native state stays valid JSON under the ceiling and changes with progress", () => {
  const goal = "a".repeat(8000);
  const make = (text: string) => ({ messages: [
    { role: "user", content: goal },
    { role: "assistant", content: text },
    { role: "tool", content: "done", status: "completed" },
  ] });
  const first = make("Investigating the architecture.");
  const second = make("Implementing the fix and running tests.");
  const state = (body: typeof first) => buildNativeAgentState(body, extractDecisionUserTurn(body)!);
  assert.notEqual(state(first), state(second));
  assert.ok(state(first).length <= 8000);
  assert.equal(JSON.parse(state(first)).goalTruncated, true);
});

test("operational evidence distinguishes reported zero from absent telemetry and hides accounts", () => {
  const route = (model: string, known: boolean, remaining: number) => ({
    provider: "p", model, connectionId: "PRIVATE_CONNECTION", quotaReadingKnown: known,
    quotaRemaining: remaining, circuitBreakerState: "CLOSED",
    p95LatencyMs: 100, latencyAssumed: false,
  }) as ProviderCandidate;
  const evidence = withNativeOperationalEvidence({ empty: "A", unknown: "B", good: "C" }, [
    route("empty", true, 0), route("unknown", false, 100),
    route("good", true, 12), route("good", true, 65),
  ]);
  assert.match(evidence.empty, /headroom among non-penalized routes 0%/);
  assert.match(evidence.unknown, /headroom among non-penalized routes unknown/);
  assert.match(evidence.good, /headroom among non-penalized routes 65%/);
  assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE_CONNECTION/);
});

test("native availability keeps unknown readings and a healthy sibling, defers reported zero and cooldown", () => {
  const route = (model: string, connectionId: string, remaining: number, known: boolean, statusPenalty = false) => ({
    model, connectionId, provider: "p", circuitBreakerState: "CLOSED",
    quotaRemaining: remaining, quotaReadingKnown: known, statusPenalty,
  }) as ProviderCandidate & { statusPenalty: boolean };
  const zero = route("sol", "a", 0, true);
  const sibling = route("sol", "b", 22, true);
  const unreadable = route("deepseek", "c", 0, false);
  const blocked = route("terra", "d", 80, true, true);
  assert.deepEqual(preferAvailableNativeRoutes([zero, sibling, unreadable, blocked]), [sibling, unreadable]);
  assert.deepEqual(preferAvailableNativeRoutes([zero, blocked]), [zero, blocked]);
  assert.deepEqual(preferAvailableNativeRoutes([zero, sibling]), [sibling]);
  const fractional = route("near", "e", 0.12, true);
  assert.match(withNativeOperationalEvidence({ near: "Near" }, [fractional]).near, /0\.12%/);
});

test("structured shell result preserves failure metadata without sending its contents", () => {
  const body = { input: [
    { type: "message", role: "user", content: "Repair the tests" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Running the test suite." }] },
    { type: "shell_call_output", output: { exit_code: 7, stderr: "AssertionError PRIVATE_OUTPUT" }, status: "completed" },
  ] };
  const turn = extractDecisionUserTurn(body)!;
  const state = buildNativeAgentState(body, turn, analyzeTaskPhase(body, turn, true));
  const evidence = JSON.parse(state).agentEvidence;
  assert.equal(evidence.latestToolBatch.reportedErrors, 1);
  assert.equal(evidence.latestToolBatch.reportedSuccesses, 0);
  assert.deepEqual(evidence.latestToolBatch.matchedErrorIndicators, ["test_failure"]);
  assert.doesNotMatch(state, /PRIVATE_OUTPUT|AssertionError/);
});

test("a recognized routine phase is not discarded when projecting the agent state", () => {
  const body = { messages: [
    { role: "user", content: "Finish the task" },
    { role: "tool", content: "done" },
  ] };
  const turn = extractDecisionUserTurn(body)!;
  const state = buildNativeAgentState(body, turn, {
    phase: "routine", boundary: 1, recentActivities: [["routine", "unknown"]],
  });
  assert.deepEqual(JSON.parse(state).agentEvidence.recentActivitiesNewestFirst, [["routine", "unknown"]]);
});

test("observed cooldown is deferred without equating unknown quota to exhaustion", () => {
  const available = { model: "cheap", quotaReadingKnown: false, quotaRemaining: 0,
    circuitBreakerState: "CLOSED" } as ProviderCandidate;
  const cooling = { ...available, model: "expensive", nativeCooldownActive: true };
  assert.deepEqual(preferAvailableNativeRoutes([cooling, available]), [available]);
  assert.deepEqual(preferAvailableNativeRoutes([cooling]), [cooling]);
});

test("mean latency is not reported as percentile latency", () => {
  const mean = { model: "model", quotaRemaining: 100, quotaReadingKnown: true,
    circuitBreakerState: "CLOSED", latencyAssumed: false,
    latencyStatistic: "mean", p95LatencyMs: 100 } as ProviderCandidate;
  const percentile = { ...mean, latencyStatistic: "p95" as const, p95LatencyMs: 500 };
  const result = withNativeOperationalEvidence({ model: "Model" }, [mean, percentile]).model;
  assert.match(result, /best measured p95 latency 500 ms/);
  assert.match(result, /best measured mean latency 100 ms/);
});

test("availability returns the original pool when no filtering is necessary", () => {
  const a = { model: "a", circuitBreakerState: "CLOSED", quotaReadingKnown: false } as ProviderCandidate;
  const b = { ...a, model: "b", quotaRemaining: 2, quotaReadingKnown: true };
  const pool = [a, b];
  assert.equal(preferAvailableNativeRoutes(pool), pool);
});

test("native state retains recent evidence for very long escaped goals without fingerprinting", () => {
  const body = { messages: [
    { role: "user", content: '"\\'.repeat(6000) + "end" },
    { role: "assistant", content: "Investigating the failing tests." },
    { role: "tool", content: "AssertionError PRIVATE", exit_code: 1 },
  ] };
  const turn = extractDecisionUserTurn(body)!;
  assert.equal(turn.stateTruncated, true);
  assert.equal(turn.fullStateDigest, undefined);
  const state = buildNativeAgentState(body, turn);
  assert.ok(state.length <= 8000);
  const parsed = JSON.parse(state);
  assert.equal(parsed.goalTruncated, true);
  assert.deepEqual(parsed.agentEvidence.latestToolBatch.matchedErrorIndicators, ["test_failure"]);
  assert.match(parsed.agentEvidence.visibleAgentProgressNewestFirst[0], /Investigating/);
  assert.doesNotMatch(state, /PRIVATE/);
});

test("Responses shell outcome arrays preserve actual failure over completed transport", () => {
  const body = { input: [
    { type: "message", role: "user", content: "Verify the fix" },
    { type: "shell_call_output", status: "completed",
      output: [{ stdout: "PRIVATE", stderr: "AssertionError", outcome: { type: "exit", exit_code: 1 } }] },
  ] };
  const state = buildNativeAgentState(body, extractDecisionUserTurn(body)!);
  const result = JSON.parse(state).agentEvidence.latestToolBatch;
  assert.equal(result.reportedErrors, 1);
  assert.equal(result.reportedSuccesses, 0);
  assert.deepEqual(result.matchedErrorIndicators, ["test_failure"]);
  assert.doesNotMatch(state, /PRIVATE/);
});

test("successful zero-failure summaries do not create false test errors", () => {
  const body = { messages: [
    { role: "user", content: "Verify the project" },
    { role: "tool", content: "0 tests failed; tests failed: 0", exit_code: 0 },
  ] };
  const result = JSON.parse(buildNativeAgentState(body, extractDecisionUserTurn(body)!)).agentEvidence.latestToolBatch;
  assert.deepEqual(result.matchedErrorIndicators, []);
  assert.equal(result.reportedSuccesses, 1);
});

test("operational payload omits redundant zero counters and unknown latency fields", () => {
  const route = { model: "m", quotaReadingKnown: false, quotaRemaining: 100,
    circuitBreakerState: "CLOSED" } as ProviderCandidate;
  const evidence = withNativeOperationalEvidence({ m: "Model" }, [route]).m;
  assert.match(evidence, /headroom among non-penalized routes unknown/);
  assert.match(evidence, /quota readings 0\/1/);
  assert.doesNotMatch(evidence, /zero-quota routes|penalized routes 0|latency unknown|open circuit routes/);
});
