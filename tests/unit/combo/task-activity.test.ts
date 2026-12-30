import test from "node:test";
import assert from "node:assert/strict";
import { analyzeTaskPhase } from "../../../open-sse/services/decision/taskPhase.ts";
import { formatTaskActivityDiagnostics } from "../../../open-sse/services/decision/taskActivity.ts";

function call(name: string, input: unknown = {}) {
  return { type: "tool_use", name, input };
}

function body(...batches: ReturnType<typeof call>[][]) {
  return {
    messages: [
      { role: "user", content: "Implementa la arquitectura y verifica las pruebas" },
      ...batches.flatMap((calls) => [
        { role: "assistant", content: calls },
        { role: "user", content: [{ type: "tool_result", content: "PRIVATE_OUTPUT" }] },
      ]),
    ],
  };
}

function native(input: unknown) {
  const result = analyzeTaskPhase(input, undefined, true);
  assert.ok(result.activity);
  assert.equal(result.phase, result.activity.activePhase);
  return result.activity;
}

test("native goal prioritizes the direct action; legacy goal is unchanged", () => {
  const request = body();
  assert.equal(native(request).goalPhase, "implementation");
  assert.equal(native(request).activePhase, "implementation");
  assert.equal(analyzeTaskPhase(request).phase, "architecture");
  assert.equal(native({ input: "No implementes todavía" }).activePhase, "unknown");
});

test("read plus edit supports implementation regardless of tool order", () => {
  for (const calls of [[call("Read"), call("Edit")], [call("Edit"), call("Read")]]) {
    const signal = native(body(calls));
    assert.equal(signal.latestActivity, "mixed");
    assert.equal(signal.activePhase, "implementation");
    assert.equal(signal.confidence, "medium");
    assert.equal(signal.source, "observed");
    assert.equal(signal.activityReason, "mixed_tool_batch");
  }
});

test("different substantive operations remain ambiguous, even after a matching activity", () => {
  const signal = native(body([call("Edit")], [call("Edit"), call("Test")]));
  assert.equal(signal.activePhase, "unknown");
  assert.equal(signal.latestActivity, "mixed");
  assert.equal(signal.unknownReason, "mixed_tool_batch");
});

test("one opaque operation can use two immediately preceding independent consistent batches", () => {
  const signal = native(body([call("Read")], [call("Grep")], [call("PRIVATE_TOOL")]));
  assert.equal(signal.activePhase, "research");
  assert.equal(signal.latestActivity, "unknown");
  assert.equal(signal.previousActivity, "research");
  assert.equal(signal.source, "corroborated");
  assert.equal(signal.confidence, "medium");
  assert.equal(signal.activityReason, "unsupported_tool");
  assert.equal(signal.unknownReasons.unsupported_tool, 1);
  assert.equal(signal.unknownReason, undefined);
});

test("single, stale or contradictory earlier evidence does not relabel unknown work", () => {
  for (const batches of [
    [[call("Read")], [call("opaque")]],
    [[call("Read")], [call("Grep")], [call("opaque")], [call("opaque")]],
    [[call("Edit")], [call("Read")], [call("opaque")]],
  ]) {
    const signal = native(body(...batches));
    assert.equal(signal.activePhase, "unknown");
    assert.equal(signal.confidence, "low");
    assert.equal(signal.unknownReason, "unsupported_tool");
  }
});

test("partially recognized batch requires matching immediately preceding evidence", () => {
  assert.equal(native(body([call("Read"), call("opaque")])).activePhase, "unknown");
  const signal = native(body([call("Read")], [call("Grep"), call("opaque")]));
  assert.equal(signal.activePhase, "research");
  assert.equal(signal.source, "corroborated");
  assert.equal(signal.latestActivity, "mixed");
});

test("task bookkeeping is administrative and never becomes a planning transition", () => {
  const signal = native(body([call("Edit")], [call("Write")], [call("TaskUpdate")]));
  assert.equal(signal.latestActivity, "administrative");
  assert.equal(signal.activePhase, "implementation");
  assert.equal(signal.source, "corroborated");
  assert.equal(native(body([call("TaskUpdate")])).activePhase, "unknown");
  assert.equal(native(body([call("EnterPlanMode")])).activePhase, "planning");
});

test("common bounded shell activity recognizes tests, build, discovery and review", () => {
  const cases = [
    ["bunx vitest run", "testing"],
    ["npx --yes tsc --noEmit", "testing"],
    ["npm run build", "testing"],
    ["pnpm run test:unit", "testing"],
    ["git status --short && git diff", "review"],
    ["rg router src || true", "research"],
    ["rg router src | head -20", "research"],
    ["gh pr view 51", "review"],
  ] as const;
  for (const [command, expected] of cases) {
    assert.equal(native(body([call("Bash", { command })])).activePhase, expected, command);
  }
});

test("unsupported shell, substitutions, redirections and writes are not optimistic signals", () => {
  for (const command of [
    "git push --force",
    "git commit -m change",
    "find . -exec echo {} ;",
    "rg router > result",
    "rg router || arbitrary",
    "rg $(unknown)",
    "rg router && arbitrary",
    "bun scripts/unknown.ts",
    "x".repeat(4097),
  ]) {
    const signal = native(body([call("Bash", { command })]));
    assert.equal(signal.activePhase, "unknown", command.slice(0, 60));
    assert.equal(signal.unknownReasons.unsupported_shell_command, 1);
  }
});

test("OpenAI Chat Completions, Anthropic and Responses use equivalent local evidence", () => {
  assert.equal(native(body([call("mcp__PRIVATE_SERVER__read_file")])).activePhase, "research");
  assert.equal(native({
    messages: [
      { role: "user", content: "Inspect the repository" },
      { role: "assistant", tool_calls: [{ function: { name: "apply_patch", arguments: "{}" } }] },
      { role: "tool", content: "PRIVATE_OUTPUT" },
    ],
  }).activePhase, "implementation");
  const responses = (item: unknown) => ({
    input: [
      { role: "user", content: "Inspect the repository" },
      item,
      { type: "function_call_output", output: "PRIVATE_OUTPUT" },
    ],
  });
  assert.equal(native(responses({ type: "function_call", name: "exec_command",
    arguments: JSON.stringify({ cmd: "rg route src" }) })).activePhase, "research");
  assert.equal(native(responses({ type: "apply_patch_call" })).activePhase, "implementation");
  assert.equal(native(responses({ type: "local_shell_call", action: {
    command: ["/bin/bash", "-lc", "bunx vitest run"],
  } })).activePhase, "testing");
  assert.equal(native(responses({ type: "shell_call", action: {
    commands: ["git status --short", "git diff"],
  } })).activePhase, "review");
});

test("new genuine human turn resets earlier activity; results without calls remain unknown", () => {
  const request = body([call("Read")], [call("Grep")]);
  const fresh = { messages: [...request.messages, { role: "user", content: "Revisa los cambios" }] };
  assert.equal(native(fresh).activePhase, "review");
  assert.deepEqual(native(fresh).counts, {});
  const missing = native({ messages: [
    { role: "user", content: "Implement changes" },
    { role: "tool", content: "PRIVATE_OUTPUT" },
  ] });
  assert.equal(missing.latestActivity, "none");
  assert.equal(missing.unknownReason, "no_activity");
});

test("bounded windows and clipped batches expose uncertainty rather than false certainty", () => {
  const long = body(...Array.from({ length: 140 }, () => [call("Read")]));
  assert.equal(native(long).historyTruncated, true);
  assert.equal(native(long).counts.research, 8);
  const clipped = native(body([call("Read")], [call("Read")],
    Array.from({ length: 33 }, () => call("Read"))));
  assert.equal(clipped.activePhase, "unknown");
  assert.equal(clipped.unknownReasons.batch_truncated, 1);
});

test("diagnostics and returned signals contain only bounded evidence, not payloads", () => {
  const signal = native(body(
    [call("mcp__PRIVATE_SERVER__read_file", { path: "PRIVATE_PATH" })],
    [call("Bash", { command: "rg PRIVATE_COMMAND src" })],
    [call("PRIVATE_TOOL", { secret: "PRIVATE_ARGUMENT" })]
  ));
  assert.doesNotMatch(JSON.stringify(signal), /PRIVATE_/);
  assert.doesNotMatch(formatTaskActivityDiagnostics(signal), /PRIVATE_/);
  assert.match(formatTaskActivityDiagnostics(signal), /latestActivity=unknown/);
  assert.match(formatTaskActivityDiagnostics(signal), /phaseSource=corroborated/);
});

test("legacy mode still preserves planning through reads and transitions on edits", () => {
  const request = body([call("Read")]);
  assert.equal(analyzeTaskPhase(request).phase, "architecture");
  assert.equal(analyzeTaskPhase(body([call("Read")], [call("Edit")])).phase, "implementation");
  assert.equal(analyzeTaskPhase(body([call("Read"), call("Edit")])).phase, "unknown");
  assert.equal(analyzeTaskPhase(body([call("Edit")])).activity, undefined);
});

test("native classifier failure is a local unknown diagnostic and never throws", () => {
  const request = body([call("Read")]);
  const message = request.messages[1];
  Object.defineProperty(message, "content", {
    get() { throw new Error("PRIVATE_CLASSIFIER_FAILURE"); },
  });
  const signal = native(request);
  assert.equal(signal.activePhase, "unknown");
  assert.equal(signal.unknownReason, "analysis_failed");
  assert.equal(signal.source, "insufficient");
  assert.doesNotMatch(JSON.stringify(signal), /PRIVATE_CLASSIFIER_FAILURE/);
  // The optional diagnostic path also tolerates an extraction fault.
  const badEnvelope = Object.defineProperty({}, "messages", {
    get() { throw new Error("PRIVATE_ENVELOPE_FAILURE"); },
  });
  assert.equal(native(badEnvelope).unknownReason, "analysis_failed");
});

test("native shell quoting, wrappers and discarded output no longer erase recognized activity", () => {
  const cases = [
    ["rg 'interface A<T> { x: string }' src | head -20", "research"],
    ["rg 'a || true' src", "research"],
    ["rg router 2>/dev/null || true", "research"],
    ["/bin/bash -lc 'git diff --stat | head -20'", "review"],
    ["git -C '/work tree' --no-pager diff", "review"],
    ["node --test tests/unit/router.test.ts", "testing"],
    ["git branch --show-current", "research"],
    ["rg router src | jq -r .", "research"],
  ] as const;
  for (const [command, expected] of cases) {
    const signal = native(body([call("Bash", { command })]));
    assert.equal(signal.activePhase, expected, command);
    assert.equal(signal.source, "observed");
  }
  // Legacy behavior remains unchanged.
  assert.equal(analyzeTaskPhase(body([call("Bash", { command: "rg 'A<T>' src" })])).phase, "unknown");
});

test("native argv is not reinterpreted as a shell fragment", () => {
  const signal = native({
    input: [
      { role: "user", content: "Inspect the repository" },
      { type: "local_shell_call", action: { command: ["rg", "x; git push > result", "src"] } },
      { type: "local_shell_call_output", output: "PRIVATE_OUTPUT" },
    ],
  });
  assert.equal(signal.activePhase, "research");
  assert.doesNotMatch(JSON.stringify(signal), /git push|PRIVATE_OUTPUT/);
});

test("native shell metadata is bounded separately from the command", () => {
  const request = {
    messages: [
      { role: "user", content: "Inspect the repository" },
      { role: "assistant", tool_calls: [{ function: {
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "rg router src", description: "x".repeat(5000) }),
      } }] },
      { role: "tool", content: "PRIVATE_OUTPUT" },
    ],
  };
  assert.equal(native(request).activePhase, "research");
  assert.equal(analyzeTaskPhase(request).phase, "unknown");
  assert.equal(native(body([call("Bash", { command: "rg " + "x".repeat(4096) })])).activePhase, "unknown");
});
