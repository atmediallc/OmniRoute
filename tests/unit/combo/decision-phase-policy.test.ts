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
  const instructions = phaseDecisionInstructions(config, {}, "testing", { cheap: "ordinary" });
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
