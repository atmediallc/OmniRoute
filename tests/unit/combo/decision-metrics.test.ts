import test from "node:test";
import assert from "node:assert/strict";
import { recordDecisionMetric, getDecisionMetrics, resetDecisionMetrics } from "../../../open-sse/services/decision/metrics.ts";
test("decision counters distinguish fresh, joined, reused and fallback; reset removes history", () => {
  resetDecisionMetrics();
  recordDecisionMetric("a", { kind: "fresh", latencyMs: 12 });
  recordDecisionMetric("a", { kind: "coalesced" });
  recordDecisionMetric("a", { kind: "reused" });
  recordDecisionMetric("a", { kind: "accepted", model: "m", confidence: 0.8 });
  recordDecisionMetric("a", { kind: "fallback", reason: "timeout" });
  recordDecisionMetric("a", { kind: "matchedExecutions" });
  recordDecisionMetric("a", { kind: "changedExecutions" });
  const result = getDecisionMetrics("a");
  assert.equal(result?.fresh, 1);
  assert.equal(result?.coalesced, 1);
  assert.equal(result?.reused, 1);
  assert.equal(result?.fallbackReasons.timeout, 1);
  assert.equal(result?.matchedExecutions, 1);
  assert.equal(result?.changedExecutions, 1);
  assert.equal(getDecisionMetrics("b"), undefined);
  resetDecisionMetrics("a");
  assert.equal(getDecisionMetrics("a"), undefined);
  recordDecisionMetric("a", { kind: "reused" });
  assert.equal(getDecisionMetrics("a")?.fresh, 0);
});

test("phase and rejected-choice analytics are isolated, bounded and resettable", () => {
  resetDecisionMetrics();
  recordDecisionMetric("a", { kind: "phase", phase: "architecture" });
  recordDecisionMetric("a", { kind: "rejectedChoice", model: "strategic" });
  recordDecisionMetric("a", { kind: "rejectedChoice", model: "strategic" });
  const snapshot = getDecisionMetrics("a");
  assert.equal(snapshot?.phases?.architecture, 1);
  assert.equal(snapshot?.rejectedChoices?.strategic, 2);
  if (snapshot?.rejectedChoices) snapshot.rejectedChoices.strategic = 100;
  assert.equal(getDecisionMetrics("a")?.rejectedChoices?.strategic, 2);
  assert.equal(getDecisionMetrics("b"), undefined);
  resetDecisionMetrics("a");
  assert.equal(getDecisionMetrics("a"), undefined);
});

test("executed phases count actual successful callbacks separately from decisions", () => {
  resetDecisionMetrics();
  recordDecisionMetric("a", { kind: "phase", phase: "testing" });
  recordDecisionMetric("a", { kind: "executedPhase", phase: "testing", model: "cheap" });
  recordDecisionMetric("a", { kind: "executedPhase", phase: "testing", model: "cheap" });
  const view = getDecisionMetrics("a");
  assert.equal(view?.phases?.testing, 1);
  assert.equal(view?.executedByPhase?.["testing · cheap"], 2);
  if (view?.executedByPhase) view.executedByPhase["testing · cheap"] = 50;
  assert.equal(getDecisionMetrics("a")?.executedByPhase?.["testing · cheap"], 2);
  resetDecisionMetrics();
});

test("native activity and uncertainty counters remain distinct and snapshots are isolated", () => {
  resetDecisionMetrics();
  recordDecisionMetric("activity", {
    kind: "phase",
    phase: "research",
    activity: {
      goalPhase: "implementation",
      activePhase: "research",
      latestActivity: "unknown",
      previousActivity: "research",
      confidence: "medium",
      source: "corroborated",
      activityReason: "unsupported_tool",
      counts: { research: 2, unknown: 1 },
      unknownReasons: { unsupported_tool: 1 },
      historyTruncated: false,
    },
  });
  const view = getDecisionMetrics("activity");
  assert.equal(view?.phases?.research, 1);
  assert.equal(view?.latestActivities?.unknown, 1);
  assert.equal(view?.phaseSources?.corroborated, 1);
  assert.equal(view?.phaseConfidence?.medium, 1);
  assert.equal(view?.activityReasons?.unsupported_tool, 1);
  assert.equal(view?.recentUnknownActivityReasons?.unsupported_tool, 1);
  assert.equal(view?.unknownPhaseReasons, undefined);
  if (view?.latestActivities) view.latestActivities.unknown = 50;
  assert.equal(getDecisionMetrics("activity")?.latestActivities?.unknown, 1);
  resetDecisionMetrics();
});
