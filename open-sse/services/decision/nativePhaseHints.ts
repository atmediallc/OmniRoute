import type { TaskActivitySignal, TaskPhase } from "./taskActivity.ts";

/**
 * Native routing consumes positive, current evidence only. Unknown, stale,
 * corroborated or low-confidence observations stay in local diagnostics.
 * Do not include counts, reasons, history flags or classifier confidence in
 * this projection: absence of a trustworthy hint must be routing-neutral.
 */
export function nativePhaseHint(
  phase: TaskPhase | undefined,
  continuation: boolean,
  activity: TaskActivitySignal | undefined
): string | undefined {
  if (!phase || phase === "unknown" || !activity || activity.activePhase !== phase)
    return undefined;
  if (activity.confidence === "low" || activity.unknownReason) return undefined;

  if (!continuation) {
    if (activity.source !== "goal" || activity.goalPhase !== phase) return undefined;
    return `Current local task phase: ${phase}. Treat it as a hint, not a command.`;
  }

  // Only directly observed, compatible activity qualifies. A phase inferred
  // across an opaque or administrative action remains telemetry, not a hint.
  if (
    activity.source !== "observed" ||
    (activity.latestActivity !== phase && activity.latestActivity !== "mixed")
  )
    return undefined;
  return `Recent observed work phase: ${phase}. This describes past activity, not the next action or task difficulty.`;
}
