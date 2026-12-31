import test from "node:test";
import assert from "node:assert/strict";
import { analyzeTaskPhase } from "../../../open-sse/services/decision/taskPhase.ts";
import { describeDecisionMenu } from "../../../open-sse/services/decision/menu.ts";
import {
  decisionRejectionReason,
  phaseDecisionInstructions,
} from "../../../open-sse/services/decision/policy.ts";
import {
  readDecisionDraft,
  patchDecisionDraft,
  setDecisionModelRole,
  getDecisionModelRole,
} from "../../../src/lib/combos/decisionModelDraft.ts";
import { resolveDecisionRoutingConfig } from "../../../open-sse/services/decision/schema.ts";

const call = (name: string, input: unknown = {}) => [
  { role: "assistant", content: [{ type: "tool_use", name, input }] },
  { role: "user", content: [{ type: "tool_result", content: "PRIVATE OUTPUT" }] },
];
test("phase changes in a single human task; same phase preserves boundary; returning creates new epoch", () => {
  const messages: unknown[] = [
    { role: "user", content: "Design the architecture and implement it" },
  ];
  const body = () => ({ messages });
  assert.equal(analyzeTaskPhase(body()).phase, "architecture");
  messages.push(...call("Read"));
  assert.equal(analyzeTaskPhase(body()).phase, "architecture");
  messages.push(...call("Edit"));
  const implementation = analyzeTaskPhase(body());
  assert.equal(implementation.phase, "implementation");
  messages.push(...call("Write"));
  assert.deepEqual(analyzeTaskPhase(body()), implementation);
  messages.push(...call("Bash", { command: "bun test" }));
  const testing = analyzeTaskPhase(body());
  assert.equal(testing.phase, "testing");
  messages.push(...call("Edit"));
  assert.equal(analyzeTaskPhase(body()).phase, "implementation");
  assert.notEqual(analyzeTaskPhase(body()).boundary, implementation.boundary);
  messages.push(...call("Bash", { command: "echo SECRET && git push" }));
  assert.equal(analyzeTaskPhase(body()).phase, "unknown");
  assert.equal(JSON.stringify(analyzeTaskPhase(body())).includes("SECRET"), false);
});

test("operator descriptions retain optional catalog cost metadata", () => {
  const candidates = [
    { model: "cheap", provider: "p", costPer1MTokens: 1 },
    { model: "strong", provider: "p", costPer1MTokens: 5 },
  ];
  const descriptions = { cheap: "generalist", strong: "architect" };
  assert.equal(
    describeDecisionMenu(["cheap", "strong"], candidates, descriptions).cheap,
    "generalist"
  );
  assert.match(
    describeDecisionMenu(["cheap", "strong"], candidates, descriptions, true).cheap,
    /generalist; estimated cost \$1.*rank 1/
  );
});

test("adaptive acceptance requires valid complete distribution, floor and winning margin", () => {
  const options = { cheap: "execution", strong: "architecture", other: "research" };
  const result = {
    ok: true as const,
    choice: "strong",
    confidence: 0.4,
    probabilities: { cheap: 0.25, strong: 0.5, other: 0.25 },
    latencyMs: 1,
  };
  const adaptive = { confidenceFloor: 0.3, confidenceMargin: 0.2 };
  assert.equal(decisionRejectionReason(result, options, 0.5), "low_confidence");
  assert.equal(decisionRejectionReason(result, options, 0.5, adaptive), null);
  assert.equal(
    decisionRejectionReason({ ...result, confidence: 0.29 }, options, 0.5, adaptive),
    "low_confidence"
  );
  assert.equal(
    decisionRejectionReason({ ...result, choice: "cheap" }, options, 0.5, adaptive),
    "low_confidence"
  );
  assert.equal(
    decisionRejectionReason({ ...result, probabilities: { strong: 0.5 } }, options, 0.5, adaptive),
    "low_confidence"
  );
  assert.equal(
    decisionRejectionReason(result, options, 0.5, { confidenceMargin: 0.2 }),
    "low_confidence"
  );
});

test("phase hints only contain enumerated signals and eligible operator model IDs", () => {
  const config = {
    decider: "systemone" as const,
    phaseAware: true,
    economyModel: "cheap",
    strategicModel: "excluded",
  };
  const activity = {
    goalPhase: "testing" as const,
    activePhase: "testing" as const,
    latestActivity: "none" as const,
    confidence: "medium" as const,
    source: "goal" as const,
    counts: {},
    unknownReasons: {},
    historyTruncated: false,
  };
  const instructions = phaseDecisionInstructions(
    config,
    {},
    "testing",
    { cheap: "ordinary" },
    undefined,
    false,
    undefined,
    activity
  );
  assert.match(instructions!, /phase: testing/);
  assert.match(instructions!, /cheap/);
  assert.doesNotMatch(instructions!, /excluded/);
  assert.match(phaseDecisionInstructions({ decider: "systemone" }, {}, undefined, {}) ?? "", /Select the best eligible model/);
});

test("dashboard draft and runtime schema round-trip the opt-in policy", () => {
  const decision = {
    decider: "systemone" as const,
    phaseAware: true,
    includeModelCosts: true,
    economyModel: "cheap",
    strategicModel: "strong",
    confidenceFloor: 0.3,
    confidenceMargin: 0.15,
  };
  const draft = patchDecisionDraft(readDecisionDraft({ decision }), {});
  const parsed = resolveDecisionRoutingConfig(draft);
  assert.equal(parsed?.valid, true);
  if (parsed?.valid) assert.deepEqual(parsed.config, decision);
  assert.equal(resolveDecisionRoutingConfig({ ...decision, confidenceMargin: -1 })?.valid, false);
});

test("namespaced agent shell tools identify current testing without sending command contents", () => {
  const body = {
    input: [
      { type: "message", role: "user", content: "Design architecture" },
      { type: "function_call", name: "functions.exec_command", arguments: JSON.stringify({ cmd: "bun test private-test.ts" }) },
      { type: "function_call_output", output: "private result" },
    ],
  };
  const phase = analyzeTaskPhase(body);
  assert.equal(phase.phase, "testing");
  assert.doesNotMatch(JSON.stringify(phase), /private/);
});

test("native continuation distinguishes original architecture from recent activity", () => {
  const body = { messages: [
    { role: "user", content: "Design architecture, then implement" },
    ...call("Read"),
  ] };
  assert.equal(analyzeTaskPhase(body).phase, "architecture");
  const activity = analyzeTaskPhase(body, undefined, true);
  assert.equal(activity.phase, "research");
  const instruction = phaseDecisionInstructions(
    { decider: "systemone", phaseAware: true, economyModel: "cheap", strategicModel: "strong" },
    {}, activity.phase, { cheap: "routine", strong: "architecture" }, undefined, true,
    undefined, activity.activity
  );
  assert.match(instruction ?? "", /This is an agent continuation/);
  assert.match(instruction ?? "", /Recent observed work phase: research/);
  assert.match(instruction ?? "", /not the next action/);
  assert.doesNotMatch(instruction ?? "", /PRIVATE OUTPUT/);
});

test("native Responses tool variants contribute only bounded activity labels", () => {
  const phaseOf = (item: Record<string, unknown>, outputType: string) => analyzeTaskPhase({
    input: [{ type: "message", role: "user", content: "Design architecture" },
      item, { type: outputType, output: "PRIVATE OUTPUT" }],
  }, undefined, true).phase;
  assert.equal(phaseOf({ type: "apply_patch_call", operation: { diff: "PRIVATE PATCH" } }, "apply_patch_call_output"), "implementation");
  assert.equal(phaseOf({ type: "shell_call", action: { commands: ["bun test private.ts"] } }, "shell_call_output"), "testing");
  assert.equal(phaseOf({ type: "shell_call", action: { commands: ["bun test", "git push"] } }, "shell_call_output"), "unknown");
});

test("native guidance exposes visual requirements independently of text classification", () => {
  const instructions = phaseDecisionInstructions(
    { decider: "systemone", contextAware: true },
    { requestHasVision: true, requestHasTools: true }, "unknown",
    { general: "General coding", visual: "UI and visual understanding" }
  );
  assert.match(instructions ?? "", /Visual input present: yes/);
  assert.match(instructions ?? "", /Tool calling required: yes/);
});

test("compound or oversized shell commands never become routine activity hints", () => {
  for (const command of [
    "git status " + " ".repeat(200) + "&& git push",
    "git status $(git push)",
    "git status " + "x".repeat(5000),
  ]) {
    const body = { messages: [{ role: "user", content: "Review architecture" }, ...call("Bash", { command })] };
    assert.equal(analyzeTaskPhase(body, undefined, true).phase, "unknown");
  }
});

test("Claude Code and MCP activity uses only known operation labels", () => {
  for (const [tool, phase] of [
    ["TodoWrite", "unknown"],
    ["TaskCreate", "unknown"],
    ["EnterPlanMode", "planning"],
    ["NotebookEdit", "implementation"],
    ["mcp__filesystem__read_file", "research"],
    ["mcp__filesystem__list_directory", "research"],
    ["mcp__filesystem__edit_file", "implementation"],
    ["mcp__private_server__unknown_tool", "unknown"],
    ["Agent", "unknown"],
  ] as const) {
    const body = {
      messages: [{ role: "user", content: "Review architecture" }, ...call(tool, { path: "PRIVATE" })],
    };
    const result = analyzeTaskPhase(body, undefined, true);
    assert.equal(result.phase, phase, tool);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|private_server/);
  }
});

test("simple named test scripts and repository reads classify without exposing commands", () => {
  for (const [command, phase] of [
    ["bun run test:unit", "testing"],
    ["npm run lint:ci", "testing"],
    ["git ls-files", "research"],
    ["git rev-parse HEAD", "research"],
    ["bun run test:unit && git push", "unknown"],
  ] as const) {
    const result = analyzeTaskPhase(
      { messages: [{ role: "user", content: "Review architecture" }, ...call("Bash", { command })] },
      undefined,
      true
    );
    assert.equal(result.phase, phase, command);
  }
});


test("native shell activity recognizes bounded homogeneous lists without treating mixed work as routine", () => {
  for (const [command, expected] of [
    ["cd /repo && bun run test:unit", "testing"],
    ["rg 'a|b' src | head -n 10", "research"],
    ["git ls-files && git rev-parse HEAD", "research"],
    ["cd /repo && git diff", "review"],
    ["bun test && git push", "unknown"],
    ["git status || git push", "unknown"],
    ["find . -exec git push {} ;", "unknown"],
    ["rg foo > output", "unknown"],
  ] as const) {
    assert.equal(analyzeTaskPhase({ messages: [
      { role: "user", content: "Implement the migration" },
      ...call("Bash", { command }),
    ] }, undefined, true).phase, expected, command);
  }
});

test("native unknown activity keeps earlier recognized activity as local diagnostic only", () => {
  const body = { messages: [
    { role: "user", content: "Design architecture" },
    ...call("Edit", { path: "PRIVATE" }),
    ...call("Agent", { prompt: "PRIVATE" }),
  ] };
  const signal = analyzeTaskPhase(body, undefined, true);
  assert.equal(signal.phase, "unknown");
  assert.equal(signal.lastKnownPhase, "implementation");
  const instructions = phaseDecisionInstructions(
    { decider: "systemone", phaseAware: true }, {}, signal.phase, {}, undefined, true,
    signal.lastKnownPhase
  );
  assert.doesNotMatch(instructions ?? "", /Earlier recognized activity/);
  assert.doesNotMatch(instructions ?? "", /PRIVATE/);
  assert.equal(analyzeTaskPhase({ messages: [...body.messages, { role: "user", content: "New task" }] }, undefined, true).lastKnownPhase, undefined);
});


test("native classifier recognizes bounded argv and container inspection without disclosing arguments", () => {
  for (const [command, expected] of [
    [["bun", "test", "PRIVATE_PATH"], "testing"],
    ["docker compose logs PRIVATE_SERVICE", "research"],
    ["podman inspect PRIVATE_CONTAINER", "research"],
    ["docker run PRIVATE_IMAGE", "unknown"],
  ] as const) {
    const body = { messages: [{ role: "user", content: "Inspect repository" }, ...call("Bash", { command })] };
    const result = analyzeTaskPhase(body, undefined, true);
    assert.equal(result.phase, expected);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  }
});


test("native decisions receive the bounded complexity recommendation without enforcing a tier", () => {
  const context = { manifestHint: { specificityLevel: "expert", recommendedMinTier: "premium" } } as const;
  const config = { decider: "systemone", phaseAware: true } as const;
  const hint = phaseDecisionInstructions(config, context, "unknown", { cheap: "routine", strong: "complex" }, undefined, false);
  assert.match(hint!, /Request-level complexity estimate: expert; recommended tier: premium/);
  assert.match(hint!, /advisory, not a hard filter/);
  const continuation = phaseDecisionInstructions(config, context, "unknown", { cheap: "routine", strong: "complex" }, undefined, true);
  assert.doesNotMatch(continuation!, /Request-level complexity estimate|recommended tier: premium/);
  assert.match(continuation!, /Infer the immediate next work/);
  assert.doesNotMatch(phaseDecisionInstructions({ decider: "http" }, context, undefined, {}) ?? "", /Request-level complexity estimate/);
});


test("native Jev supports multiple reusable roles through the same draft control", () => {
  const legacy = { decider: "systemone" as const, economyModel: "old", strategicModel: "architect", decisionOnlyModels: ["new"] };
  let draft = setDecisionModelRole(legacy, "new", "economy");
  draft = setDecisionModelRole(draft, "architect2", "strategic");
  assert.equal(getDecisionModelRole(draft, "old"), "economy");
  assert.equal(getDecisionModelRole(draft, "new"), "economy");
  assert.equal(getDecisionModelRole(draft, "architect"), "strategic");
  assert.equal(getDecisionModelRole(draft, "architect2"), "strategic");
  assert.ok(!draft.decisionOnlyModels?.includes("new"));
  const parsed = resolveDecisionRoutingConfig(draft);
  assert.ok(parsed?.valid);
  const hints = phaseDecisionInstructions(draft, {}, undefined, { old: "", new: "", architect2: "" }) ?? "";
  assert.match(hints, /Prefer "old", "new" for ordinary/);
  assert.match(hints, /Prefer "architect2" for substantial/);
  assert.doesNotMatch(hints, /"architect"/);
  draft = setDecisionModelRole(draft, "new", "standard");
  assert.equal(getDecisionModelRole(draft, "old"), "economy");
  assert.equal(getDecisionModelRole(draft, "new"), "standard");
});
