import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSemanticRanking,
  decisionInstructions,
  phaseDecisionInstructions,
  decisionRejectionReason,
  validatedDecisionProbabilities,
  prioritizeDecisionTarget,
  effectiveDecisionConfig,
} from "../../../open-sse/services/decision/policy.ts";
import { getModePack } from "../../../open-sse/services/autoCombo/modePacks.ts";
import { analyzeTaskPhase } from "../../../open-sse/services/decision/taskPhase.ts";
import { getDecisionOnlyModels } from "../../../open-sse/services/decision/modelPolicy.ts";

test("decision-only ids normalize provider/model spellings to the candidate model id", () => {
  const models = getDecisionOnlyModels({
    valid: true,
    config: { decider: "systemone", decisionOnlyModels: ["provider/premium", "gpt-4o"] },
  });
  assert.equal(models.has("premium"), true);
  assert.equal(models.has("provider/premium"), true);
  assert.equal(models.has("gpt-4o"), true);
});

test("a Git write is not a routine continuation signal", () => {
  const continuation = (command: string) => ({
    messages: [
      { role: "user", content: "Design the architecture" },
      { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command } }] },
      { role: "user", content: [{ type: "tool_result" }] },
    ],
  });
  for (const command of ["git push --force", "git commit -m change", "git add ."]) {
    assert.equal(analyzeTaskPhase(continuation(command)).phase, "unknown", command);
  }
  assert.equal(analyzeTaskPhase(continuation("git status --short")).phase, "routine");
});

const options = { cheap: "draft", capable: "coding", third: "review" };
const answer = {
  ok: true,
  choice: "capable",
  confidence: 0.8,
  latencyMs: 1,
  probabilities: { cheap: 0.1, capable: 0.8, third: 0.1 },
} as const;

test("only complete normalized distributions can rank candidates", () => {
  assert.deepEqual(validatedDecisionProbabilities(answer, options), answer.probabilities);
  const invalid: Record<string, number>[] = [
    { capable: 0.8 },
    { cheap: 0.1, capable: 0.8, other: 0.1 },
    { cheap: 0.1, capable: 0.8, third: 0.5 },
    { cheap: -0.1, capable: 0.8, third: 0.3 },
  ];
  for (const probabilities of invalid) {
    assert.equal(validatedDecisionProbabilities({ ...answer, probabilities }, options), undefined);
  }
  const candidates = [
    { provider: "a", model: "cheap" },
    { provider: "b", model: "capable" },
    { provider: "b", model: "capable" },
    { provider: "c", model: "third" },
  ];
  assert.deepEqual(
    buildSemanticRanking(candidates, answer.probabilities).map((x) => x.model),
    ["capable", "cheap", "third"]
  );
  assert.deepEqual(buildSemanticRanking(candidates, { cheap: 0, capable: 1, third: 0 }), []);
});

test("shared acceptance rejects invalid confidence and out-of-menu answers", () => {
  assert.equal(decisionRejectionReason(answer, options, 0.65), null);
  assert.equal(
    decisionRejectionReason({ ...answer, confidence: 0.4 }, options, 0.65),
    "low_confidence"
  );
  assert.equal(
    decisionRejectionReason({ ...answer, confidence: NaN }, options, 0),
    "invalid_response"
  );
  assert.equal(
    decisionRejectionReason({ ...answer, choice: "missing" }, options, 0),
    "out_of_menu"
  );
});

test("execution hints are opt-in and contain only bounded routing signals", () => {
  assert.equal(decisionInstructions(false, { taskType: "coding" }), undefined);
  const instructions = decisionInstructions(true, {
    estimatedInputTokens: 180000,
    requestHasTools: true,
    taskType: "coding",
  });
  assert.match(instructions ?? "", /180000/);
  assert.match(instructions ?? "", /Tool calling required: yes/);
  assert.equal(decisionInstructions(true, { taskType: "SECRET" }), undefined);
});

test("Agentic Coding scoring profile is normalized and prioritizes task fit over cost", () => {
  const pack = getModePack("agentic-coding");
  assert.ok(pack);
  assert.ok(Math.abs(Object.values(pack).reduce((sum, n) => sum + n, 0) - 1) < 1e-9);
  assert.ok(pack.taskFit > pack.costInv);
});

test("decision target restoration never resurrects filtered or lower-tier candidates", () => {
  const targets = [
    { model: "cheap", primary: true },
    { model: "capable", primary: false },
    { model: "capable", primary: true },
  ];
  assert.deepEqual(
    prioritizeDecisionTarget(targets, (t) => t.primary && t.model === "capable"),
    [targets[2], targets[0], targets[1]]
  );
  assert.equal(
    prioritizeDecisionTarget(targets.slice(0, 2), (t) => t.primary && t.model === "missing").length,
    2
  );
  assert.deepEqual(
    prioritizeDecisionTarget(targets.slice(0, 2), (t) => t.primary && t.model === "capable"),
    targets.slice(0, 2)
  );
});

test("decision-only preserves exact namespaced model IDs", () => {
  const id = "custom-namespace/premium-model";
  const models = getDecisionOnlyModels({
    valid: true,
    config: { decider: "systemone", decisionOnlyModels: [id] },
  });
  assert.ok(models.has(id));
});

test("native settings ignore legacy tuning without mutating saved config", () => {
  const saved = {
    decider: "systemone" as const, minConfidence: 0.5,
    confidenceFloor: 0.3, confidenceMargin: 0.15, taskCacheMinutes: 15,
    phaseAware: false, contextAware: false, includeModelCosts: false,
  };
  const config = effectiveDecisionConfig(saved);
  assert.equal(config.minConfidence, undefined);
  assert.equal(config.taskCacheMinutes, 0);
  assert.equal(config.phaseAware, true);
  assert.equal(config.contextAware, true);
  assert.equal(config.includeModelCosts, true);
  assert.equal(saved.taskCacheMinutes, 15);
  const http = { ...saved, decider: "http" as const };
  assert.equal(effectiveDecisionConfig(http), http);
  const weak = { ...answer, confidence: 0.33 };
  assert.equal(decisionRejectionReason(weak, options, saved.minConfidence, config), null);
  assert.equal(decisionRejectionReason({ ...weak, choice: "cheap" }, options, undefined, config), "invalid_response");
  assert.equal(decisionRejectionReason({ ...weak, probabilities: { capable: 1 } }, options, undefined, config), "invalid_response");
  assert.equal(decisionRejectionReason({ ...weak, confidence: NaN }, options, undefined, config), "invalid_response");
});

test("native validation rejects array distributions and non-string choices", () => {
  const config = { decider: "systemone" as const };
  const numericMenu = { "0": "first", "1": "second" };
  const malformed = {
    ...answer, choice: "0",
    probabilities: [0.8, 0.2] as unknown as Record<string, number>,
  };
  assert.equal(decisionRejectionReason(malformed, numericMenu, undefined, config), "invalid_response");
  assert.equal(decisionRejectionReason({ ...answer, choice: 0 as unknown as string }, numericMenu, undefined, config), "invalid_response");
  assert.deepEqual(buildSemanticRanking([
    { provider: "p", model: "constructor" },
    { provider: "p", model: "cheap" },
    { provider: "p", model: "capable" },
  ], { cheap: 0.4, capable: 0.6 }), [
    { provider: "p", model: "capable" }, { provider: "p", model: "cheap" },
  ]);
});

test("unknown and inferred native activity are prompt-neutral, including historical uncertainty", () => {
  const config = effectiveDecisionConfig({ decider: "systemone", economyModel: "cheap", strategicModel: "capable" });
  const context = { taskType: "coding", requestHasTools: true, estimatedInputTokens: 1234 };
  const build = (phase: Parameters<typeof phaseDecisionInstructions>[2], continuation: boolean,
    activity?: Parameters<typeof phaseDecisionInstructions>[7]) =>
    phaseDecisionInstructions(config, context, phase, options, undefined, continuation, "research", activity);
  const baseline = build(undefined, true);
  const baseActivity = {
    goalPhase: "implementation" as const,
    counts: { research: 2, unknown: 1 },
    unknownReasons: { unsupported_tool: 1 },
    historyTruncated: true,
  };
  assert.equal(build("unknown", true), baseline);
  assert.equal(build("unknown", true, {
    ...baseActivity, activePhase: "unknown", latestActivity: "unknown",
    source: "insufficient", confidence: "low", unknownReason: "unsupported_tool",
  }), baseline);
  assert.equal(build("research", true, {
    ...baseActivity, activePhase: "research", latestActivity: "unknown",
    source: "corroborated", confidence: "medium", previousActivity: "research",
  }), baseline);
  assert.equal(build("research", true, {
    ...baseActivity, activePhase: "research", latestActivity: "mixed",
    source: "corroborated", confidence: "medium", activityReason: "mixed_tool_batch",
  }), baseline);
  assert.equal(build("research", true, {
    ...baseActivity, activePhase: "research", latestActivity: "research",
    source: "observed", confidence: "low",
  }), baseline);
  assert.equal(build("unknown", false), build(undefined, false));
  const observed = {
    ...baseActivity, activePhase: "implementation" as const, latestActivity: "implementation" as const,
    source: "observed" as const, confidence: "high" as const,
  };
  const clean = build("implementation", true, {
    ...observed, counts: { implementation: 1 }, unknownReasons: {}, historyTruncated: false,
  });
  assert.match(clean ?? "", /Recent observed work phase: implementation/);
  assert.equal(build("implementation", true, observed), clean);
  assert.doesNotMatch(clean ?? "", /unsupported_tool|Recent bounded activity counts|local evidence confidence|historyTruncated/);
});
