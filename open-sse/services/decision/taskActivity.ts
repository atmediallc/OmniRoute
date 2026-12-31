/** Request-local evidence for native System One. No request content is retained. */
export type TaskPhase =
  | "research"
  | "architecture"
  | "planning"
  | "implementation"
  | "debugging"
  | "testing"
  | "review"
  | "routine"
  | "unknown";

export type ActivityKind = TaskPhase | "administrative";
export type ObservedActivity = ActivityKind | "mixed" | "none";
export type ActivityReason =
  | "unsupported_tool"
  | "unsupported_shell_command"
  | "unsupported_payload"
  | "batch_truncated"
  | "mixed_tool_batch"
  | "administrative_activity"
  | "no_activity"
  | "unrecognized_goal"
  | "history_truncated"
  | "analysis_failed";

/** Fixed command families, not command names/arguments supplied by a client. */
export type ShellActivityFamily = "version_control" | "package_manager" | "script_runtime" | "container" | "test_runner" | "file_inspection" | "opaque";

export interface ActivityObservation {
  shellFamily?: ShellActivityFamily;
  kind: ActivityKind;
  reason?: ActivityReason;
}

export interface ActivityBatch {
  index: number;
  observations: readonly ActivityObservation[];
}

export interface TaskActivitySignal {
  goalPhase: TaskPhase;
  activePhase: TaskPhase;
  latestActivity: ObservedActivity;
  previousActivity?: Exclude<TaskPhase, "unknown">;
  confidence: "high" | "medium" | "low";
  source: "goal" | "observed" | "corroborated" | "insufficient";
  activityReason?: ActivityReason;
  unknownReason?: ActivityReason;
  counts: Partial<Record<ActivityKind, number>>;
  unknownReasons: Partial<Record<ActivityReason, number>>;
  historyTruncated: boolean;
}

interface BatchSummary {
  latest: ObservedActivity;
  phase: TaskPhase;
  candidate: TaskPhase;
  reason?: ActivityReason;
}

function summarize(batch: ActivityBatch): BatchSummary {
  const kinds = [...new Set(batch.observations.map((observation) => observation.kind))];
  const latest = kinds.length === 1 ? kinds[0] : "mixed";
  const substantive = kinds.filter(
    (kind): kind is Exclude<TaskPhase, "unknown" | "routine"> =>
      kind !== "unknown" && kind !== "routine" && kind !== "administrative"
  );
  // Reads can support a single substantive operation; two different substantive
  // actions (e.g. edit + test) are genuinely mixed, regardless of call order.
  const nonRead = substantive.filter((kind) => kind !== "research");
  const candidate =
    substantive.length === 1
      ? substantive[0]
      : nonRead.length === 1
        ? nonRead[0]
        : "unknown";
  const phase = kinds.includes("unknown")
    ? "unknown"
    : candidate !== "unknown"
      ? candidate
      : latest === "routine"
        ? "routine"
        : "unknown";
  const reasons = [...new Set(batch.observations.map((observation) => observation.reason))];
  const reason =
    latest === "mixed"
      ? "mixed_tool_batch"
      : latest === "unknown"
        ? reasons.length > 1
          ? "mixed_tool_batch"
          : (reasons[0] ?? "unsupported_tool")
        : latest === "administrative"
          ? "administrative_activity"
          : undefined;
  return { latest, phase, candidate, reason };
}

function substantivePhase(phase: TaskPhase): phase is Exclude<TaskPhase, "unknown" | "routine"> {
  return phase !== "unknown" && phase !== "routine";
}

/**
 * Batches arrive newest first, from the current human turn only. A recognized
 * past action is evidence, not proof of the agent's next step. Inference after
 * an opaque action needs corroboration in independent recent batches.
 */
export function resolveTaskActivity(
  goalPhase: TaskPhase,
  batches: readonly ActivityBatch[],
  continuation: boolean,
  historyTruncated: boolean
): TaskActivitySignal {
  const counts: TaskActivitySignal["counts"] = {};
  const unknownReasons: TaskActivitySignal["unknownReasons"] = {};
  for (const batch of batches) {
    for (const observation of batch.observations) {
      counts[observation.kind] = (counts[observation.kind] ?? 0) + 1;
      if (observation.kind === "unknown" && observation.reason) {
        unknownReasons[observation.reason] = (unknownReasons[observation.reason] ?? 0) + 1;
      }
    }
  }
  const base = { goalPhase, counts, unknownReasons, historyTruncated };
  if (!continuation) {
    return {
      ...base,
      activePhase: goalPhase,
      latestActivity: "none",
      confidence: goalPhase === "unknown" ? "low" : "medium",
      source: goalPhase === "unknown" ? "insufficient" : "goal",
      ...(goalPhase === "unknown" && { unknownReason: "unrecognized_goal" }),
    };
  }
  const latestBatch = batches[0];
  if (!latestBatch) {
    return {
      ...base,
      activePhase: "unknown",
      latestActivity: "none",
      confidence: "low",
      source: "insufficient",
      unknownReason: historyTruncated ? "history_truncated" : "no_activity",
    };
  }

  const latest = summarize(latestBatch);
  const earlier = batches.slice(1).map(summarize);
  const previousActivity = earlier.find((batch) => substantivePhase(batch.phase))?.phase;
  const common = {
    ...base,
    latestActivity: latest.latest,
    ...(previousActivity !== undefined &&
      previousActivity !== "unknown" && { previousActivity }),
    ...(latest.reason && { activityReason: latest.reason }),
  };
  if (substantivePhase(latest.phase)) {
    return {
      ...common,
      activePhase: latest.phase,
      confidence: latest.latest === latest.phase ? "high" : "medium",
      source: "observed",
    };
  }

  const prior = earlier[0]?.phase ?? "unknown";
  const priorTwo = earlier[1]?.phase ?? "unknown";
  const opaque = latest.latest === "unknown" || latest.latest === "administrative" ||
    latest.latest === "routine";
  // Never carry a phase through a clipped batch, conflicting substantive work,
  // or a run of opaque operations. One ambiguous batch can borrow evidence
  // from the immediately preceding clean observations, not an old goal.
  const truncatedBatch = latestBatch.observations.some(
    (observation) => observation.reason === "batch_truncated"
  );
  const corroborated =
    !truncatedBatch &&
    substantivePhase(prior) &&
    (opaque
      ? prior === priorTwo
      : latest.latest === "mixed" && latest.candidate === prior &&
        latestBatch.observations.some((observation) => observation.kind === "unknown"));
  if (corroborated) {
    return {
      ...common,
      activePhase: prior,
      confidence: "medium",
      source: "corroborated",
    };
  }
  if (latest.phase === "routine") {
    return { ...common, activePhase: "routine", confidence: "high", source: "observed" };
  }
  return {
    ...common,
    activePhase: "unknown",
    confidence: "low",
    source: "insufficient",
    unknownReason: latest.reason ?? "no_activity",
  };
}

/** A classifier fault is an unavailable hint, never a model-selection failure. */
export function unavailableTaskActivity(): TaskActivitySignal {
  return {
    goalPhase: "unknown",
    activePhase: "unknown",
    latestActivity: "none",
    confidence: "low",
    source: "insufficient",
    unknownReason: "analysis_failed",
    counts: {},
    unknownReasons: {},
    historyTruncated: false,
  };
}

/** All fields are bounded enums, counters or booleans. Never serialize a tool call. */
export function formatTaskActivityDiagnostics(signal: TaskActivitySignal): string {
  const reasons = Object.entries(signal.unknownReasons)
    .map(([reason, count]) => reason + ":" + count)
    .join(",");
  return [
    "goalPhase=" + signal.goalPhase,
    "latestActivity=" + signal.latestActivity,
    "phaseConfidence=" + signal.confidence,
    "phaseSource=" + signal.source,
    ...(signal.activityReason ? ["activityReason=" + signal.activityReason] : []),
    ...(signal.unknownReason ? ["unknownReason=" + signal.unknownReason] : []),
    ...(reasons ? ["unknownActivities=" + reasons] : []),
    "historyTruncated=" + signal.historyTruncated,
  ].join("; ");
}
