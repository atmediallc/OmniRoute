import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSemanticRanking,
  decisionInstructions,
  decisionRejectionReason,
  validatedDecisionProbabilities,
  prioritizeDecisionTarget,
} from "../../../open-sse/services/decision/policy.ts";
import { getModePack } from "../../../open-sse/services/autoCombo/modePacks.ts";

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
  assert.deepEqual(buildSemanticRanking(candidates, answer.probabilities).map((x) => x.model),
    ["capable", "cheap", "third"]);
  assert.deepEqual(buildSemanticRanking(candidates, { cheap: 0, capable: 1, third: 0 }), []);
});

test("shared acceptance rejects invalid confidence and out-of-menu answers", () => {
  assert.equal(decisionRejectionReason(answer, options, 0.65), null);
  assert.equal(decisionRejectionReason({ ...answer, confidence: 0.4 }, options, 0.65), "low_confidence");
  assert.equal(decisionRejectionReason({ ...answer, confidence: NaN }, options, 0), "invalid_response");
  assert.equal(decisionRejectionReason({ ...answer, choice: "missing" }, options, 0), "out_of_menu");
});

test("execution hints are opt-in and contain only bounded routing signals", () => {
  assert.equal(decisionInstructions(false, { taskType: "coding" }), undefined);
  const instructions = decisionInstructions(true, {
    estimatedInputTokens: 180000, requestHasTools: true, taskType: "coding",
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

test("native Choice acceptance is independent of the advisory winner or abstention", () => {
  const composite = { mode: "multi" as const, risk: "elevated" as const, scores: { cheap: 0.99 } };
  assert.equal(decisionRejectionReason({ ...answer, confidence: 0.98, composite }, options, 0.5), null);
  assert.equal(decisionRejectionReason({ ...answer, composite: { ...composite, selected: "cheap" } }, options, 0.5), null);
  assert.equal(decisionRejectionReason({ ...answer, confidence: 0.1, composite: { ...composite, selected: "cheap" } }, options, 0.5), "low_confidence");
  assert.equal(decisionRejectionReason({ ...answer, probabilities: { capable: 1 }, composite }, options, 0.5), "invalid_response");
  assert.equal(decisionRejectionReason({ ...answer, probabilities: { cheap: 0.8, capable: 0.1, third: 0.1 }, composite }, options, 0.5), "invalid_response");
});
test("decision target restoration never resurrects filtered or lower-tier candidates", () => {
  const targets = [{ model: "cheap", primary: true }, { model: "capable", primary: false }, { model: "capable", primary: true }];
  assert.deepEqual(prioritizeDecisionTarget(targets, t => t.primary && t.model === "capable"), [targets[2], targets[0], targets[1]]);
  assert.equal(prioritizeDecisionTarget(targets.slice(0, 2), t => t.primary && t.model === "missing").length, 2);
  assert.deepEqual(prioritizeDecisionTarget(targets.slice(0, 2), t => t.primary && t.model === "capable"), targets.slice(0, 2));
});
