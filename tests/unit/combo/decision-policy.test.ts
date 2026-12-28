import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSemanticRanking,
  decisionInstructions,
  decisionRejectionReason,
  validatedDecisionProbabilities,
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
