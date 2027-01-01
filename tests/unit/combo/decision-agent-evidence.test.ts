import assert from "node:assert/strict";
import test from "node:test";
import { buildJevAgentState } from "../../../open-sse/services/decision/agentEvidence.ts";

test("tool families are coarse structural evidence, never names or arguments", () => {
  const state = buildJevAgentState({ messages: [
    { role: "user", content: "Fix the failure" },
    { role: "assistant", content: "SECRET_ASSISTANT", tool_calls: [{ function: { name: "apply_patch", arguments: "SECRET_ARGS" } }] },
    { role: "tool", content: "SECRET_OUTPUT" },
  ] });
  assert.match(state ?? "", /last activity=edit/);
  assert.doesNotMatch(state ?? "", /apply_patch|SECRET_/);
});

test("Claude tool-result continuation recovers goal and unknown tool stays anonymous", () => {
  const state = buildJevAgentState({ messages: [
    { role: "user", content: [{ type: "text", text: "Fix it" }] },
    { role: "assistant", content: [{ type: "tool_use", name: "secret_internal_tool", input: { password: "SECRET" } }] },
    { role: "user", content: [{ type: "tool_result", content: "SECRET_OUTPUT" }] },
  ] });
  assert.match(state ?? "", /^Fix it/);
  assert.match(state ?? "", /last activity=other/);
  assert.doesNotMatch(state ?? "", /secret_internal_tool|SECRET/);
});

test("new user task resets prior activity and state stays bounded", () => {
  assert.equal(buildJevAgentState({ messages: [
    { role: "user", content: "Old task" },
    { role: "assistant", tool_calls: [{ function: { name: "run_tests" } }] },
    { role: "tool", content: "old output" },
    { role: "user", content: [{ type: "text", text: "New task" }] },
  ] }), "New task");
  const state = buildJevAgentState({ input: [
    { role: "user", content: "x".repeat(10000) },
    { type: "function_call", name: "read_file" },
    { type: "function_call_output", output: "SECRET" },
  ] });
  assert.equal(state?.length, 8000);
  assert.match(state ?? "", /last activity=read/);
});
