import test from "node:test";
import assert from "node:assert/strict";
import {
  collectTaskEvidence, parseTaskAssessment, resolvedIntelligencePhase, taskIntelligenceHint,
  type TaskEvidence,
} from "../../../open-sse/services/decision/taskIntelligenceEvidence.ts";

const evidence: TaskEvidence = {
  goalPhase: "debugging", observedPhase: "unknown", observedPhaseTrusted: false,
  recent: [["unknown"], ["testing"]], shellFamilies: ["script_runtime"],
  continuation: true, reportedErrors: 1, reportedSuccesses: 0, historyTruncated: false,
};
const answer = { phase: "debugging", complexity: "high", nextAction: "testing", confidence: 0.95 } as const;

test("finite enum-only schema rejects extra model choices, malformed and low-confidence output", () => {
  assert.deepEqual(parseTaskAssessment(JSON.stringify(answer), 0.85), answer);
  for (const bad of [
    { ...answer, model: "premium" }, { ...answer, confidence: 0.84 },
    { ...answer, confidence: 2 }, { ...answer, confidence: "0.95" },
    { ...answer, phase: "arbitrary command" }, { ...answer, nextAction: "run this" },
    { ...answer, complexity: "critical" }, null, [],
  ]) assert.equal(parseTaskAssessment(JSON.stringify(bad), 0.85), undefined);
  assert.equal(parseTaskAssessment("not json", 0.85), undefined);
  assert.equal(parseTaskAssessment(" ".repeat(2049), 0.85), undefined);
});

test("known mixed work is represented without inventing a single phase", () => {
  const mixed: TaskEvidence = { ...evidence, recent: [["implementation", "testing"]] };
  assert.equal(resolvedIntelligencePhase(mixed, answer), "mixed");
  assert.match(taskIntelligenceHint(mixed)!, /Observed recent mixed work: implementation, testing/);
  assert.doesNotMatch(taskIntelligenceHint(mixed, answer)!, /inferred work phase/);
});

test("opaque continuations do not become certain based only on original goal", () => {
  const opaque: TaskEvidence = { ...evidence, recent: [["unknown"]], shellFamilies: ["opaque"], reportedErrors: 0 };
  assert.equal(resolvedIntelligencePhase(opaque, answer), "unknown");
  assert.equal(taskIntelligenceHint(opaque, answer), undefined);
});

test("valid auxiliary inference is advisory and cannot override a trusted local phase", () => {
  assert.equal(resolvedIntelligencePhase(evidence, answer), "debugging");
  assert.match(taskIntelligenceHint(evidence, answer)!, /Auxiliary inferred work phase: debugging/);
  assert.match(taskIntelligenceHint(evidence, answer)!, /Jev alone chooses/);
  const trusted: TaskEvidence = { ...evidence, observedPhase: "review", observedPhaseTrusted: true };
  assert.equal(resolvedIntelligencePhase(trusted, answer), "review");
  assert.doesNotMatch(taskIntelligenceHint(trusted, answer)!, /inferred work phase/);
});

test("bounded projection reads explicit outcome metadata but not user or tool contents", () => {
  const body = { messages: [
    { role: "user", content: "SECRET_GOAL" },
    { role: "assistant", content: "SECRET_REASONING" },
    { role: "tool", status: "failed", content: "SECRET_OUTPUT" },
    { role: "user", content: [{ type: "tool_result", is_error: false, content: "SECRET_RESULT" }] },
    { role: "tool", content: "success" },
  ] };
  const turn = { state: "SECRET_GOAL", source: "messages" as const, index: 0, continuation: true };
  const data = collectTaskEvidence(body, turn);
  assert.equal(data.reportedErrors, 1);
  assert.equal(data.reportedSuccesses, 1);
  assert.doesNotMatch(JSON.stringify(data), /SECRET/);
  assert.equal(collectTaskEvidence(body, { ...turn, continuation: false }).reportedErrors, 0);
});

test("bounded history does not count all old events as current progress", () => {
  const body = { messages: [{ role: "user", content: "old" }, ...Array.from({ length: 100 }, () => ({ role: "tool", is_error: true }))] };
  assert.equal(collectTaskEvidence(body, { state: "old", source: "messages", index: 0, continuation: true }).reportedErrors, 32);
});

test("supporting reads do not contradict a trusted implementation phase", () => {
  const observed: TaskEvidence = { ...evidence, observedPhase: "implementation", observedPhaseTrusted: true,
    recent: [["research", "implementation"]] };
  assert.equal(resolvedIntelligencePhase(observed, answer), "implementation");
  assert.doesNotMatch(taskIntelligenceHint(observed, answer)!, /Observed recent mixed work/);
});


test("partial mixed evidence reaches Jev without claiming a resolved phase", () => {
  const partial: TaskEvidence = { ...evidence, recent: [["unknown", "implementation", "testing"]] };
  assert.equal(resolvedIntelligencePhase(partial), "unknown");
  assert.match(taskIntelligenceHint(partial)!, /Partial recent observed activity: implementation, testing/);
});


test("explicit tool failure permits a next-action hypothesis, not a fabricated phase or complexity", () => {
  const opaque: TaskEvidence = { ...evidence, recent: [["unknown"]], shellFamilies: ["opaque"], reportedErrors: 1 };
  assert.equal(resolvedIntelligencePhase(opaque, answer), "unknown");
  const hint = taskIntelligenceHint(opaque, answer)!;
  assert.match(hint, /hypothesis about next work: testing/);
  assert.doesNotMatch(hint, /inferred work phase|estimated complexity/);
});


test("a completed newer tool batch does not inherit an older failure", () => {
  const body = { messages: [
    { role: "user", content: "goal" },
    { role: "assistant", content: "first attempt" },
    { role: "tool", is_error: true },
    { role: "assistant", content: "next attempt" },
    { role: "tool", is_error: false },
  ] };
  const turn = { state: "goal", source: "messages" as const, index: 0, continuation: true };
  const data = collectTaskEvidence(body, turn);
  assert.equal(data.reportedErrors, 0);
  assert.equal(data.reportedSuccesses, 1);
});
