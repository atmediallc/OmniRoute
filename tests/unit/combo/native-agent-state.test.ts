import test from "node:test";
import assert from "node:assert/strict";
import { buildNativeAgentState } from "../../../open-sse/services/decision/nativeAgentState.ts";
import { extractDecisionUserTurn } from "../../../open-sse/services/decision/menu.ts";
import { analyzeTaskPhase } from "../../../open-sse/services/decision/taskPhase.ts";
import { withNativeOperationalEvidence } from "../../../open-sse/services/decision/nativeOperationalEvidence.ts";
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
