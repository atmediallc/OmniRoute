/** Bounded, process-local semantic decision counters; no prompts or account identities. */
import type { TaskActivitySignal } from "./taskActivity.ts";
import type { TaskIntelligenceStatus } from "./taskIntelligence.ts";

export interface DecisionMetrics {
  fresh: number;
  coalesced: number;
  reused: number;
  accepted: number;
  fallback: number;
  recovery: number;
  matchedExecutions: number;
  changedExecutions: number;
  totalDecisionLatencyMs: number;
  totalConfidence: number;
  selected: Record<string, number>;
  fallbackReasons: Record<string, number>;
  rejectedChoices?: Record<string, number>;
  phases?: Record<string, number>;
  latestActivities?: Record<string, number>;
  phaseSources?: Record<string, number>;
  phaseConfidence?: Record<string, number>;
  unknownPhaseReasons?: Record<string, number>;
  activityReasons?: Record<string, number>;
  /** Counts decisions whose recent activity window contained each unknown reason. */
  recentUnknownActivityReasons?: Record<string, number>;
  /** Successful execution callbacks, not semantic task completion. */
  executedByPhase?: Record<string, number>;
  decisionInputTokens?: number;
  decisionOutputTokens?: number;
  taskIntelligenceStatuses?: Record<string, number>;
  taskIntelligencePhases?: Record<string, number>;
  taskIntelligenceLatencyMs?: number;
}

type Event =
  | { kind: "fresh"; latencyMs: number }
  | { kind: "accepted"; model: string; confidence: number }
  | { kind: "fallback"; reason: string }
  | { kind: "rejectedChoice"; model: string }
  | { kind: "phase"; phase: string; activity?: TaskActivitySignal }
  | { kind: "executedPhase"; phase: string; model: string }
  | { kind: "usage"; inputTokens: number; outputTokens: number }
  | { kind: "taskIntelligence"; status: TaskIntelligenceStatus; latencyMs: number; resolvedPhase?: string }
  | { kind: "reused" | "coalesced" | "recovery" | "matchedExecutions" | "changedExecutions" };

const entries = new Map<string, DecisionMetrics>();

function increment(values: Record<string, number>, key: string) {
  const bounded = Object.hasOwn(values, key) || Object.keys(values).length < 50 ? key : "(other)";
  values[bounded] = (Object.hasOwn(values, bounded) ? values[bounded] : 0) + 1;
}

export function recordDecisionMetric(name: string | undefined, event: Event): void {
  if (!name) return;
  if (!entries.has(name) && entries.size >= 256) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  const entry: DecisionMetrics = entries.get(name) ?? {
    fresh: 0,
    coalesced: 0,
    reused: 0,
    accepted: 0,
    fallback: 0,
    recovery: 0,
    matchedExecutions: 0,
    changedExecutions: 0,
    totalDecisionLatencyMs: 0,
    totalConfidence: 0,
    selected: Object.create(null) as Record<string, number>,
    fallbackReasons: Object.create(null) as Record<string, number>,
  };
  if (event.kind === "taskIntelligence") {
    increment((entry.taskIntelligenceStatuses ??= Object.create(null)), event.status);
    increment((entry.taskIntelligencePhases ??= Object.create(null)), event.resolvedPhase ?? "unknown");
    entry.taskIntelligenceLatencyMs = (entry.taskIntelligenceLatencyMs ?? 0) + Math.max(0, event.latencyMs);
  } else if (event.kind === "usage") {
    entry.decisionInputTokens = (entry.decisionInputTokens ?? 0) + event.inputTokens;
    entry.decisionOutputTokens = (entry.decisionOutputTokens ?? 0) + event.outputTokens;
  } else if (event.kind === "rejectedChoice") {
    increment((entry.rejectedChoices ??= Object.create(null)), event.model);
  } else if (event.kind === "phase") {
    increment((entry.phases ??= Object.create(null)), event.phase);
    if (event.activity) {
      const activity = event.activity;
      increment((entry.latestActivities ??= Object.create(null)), activity.latestActivity);
      increment((entry.phaseSources ??= Object.create(null)), activity.source);
      increment((entry.phaseConfidence ??= Object.create(null)), activity.confidence);
      if (activity.unknownReason)
        increment((entry.unknownPhaseReasons ??= Object.create(null)), activity.unknownReason);
      if (activity.activityReason)
        increment((entry.activityReasons ??= Object.create(null)), activity.activityReason);
      for (const reason of Object.keys(activity.unknownReasons))
        increment((entry.recentUnknownActivityReasons ??= Object.create(null)), reason);
    }
  } else if (event.kind === "executedPhase") {
    increment((entry.executedByPhase ??= Object.create(null)), `${event.phase} · ${event.model}`);
  } else {
    entry[event.kind]++;
  }
  if (event.kind === "fresh") entry.totalDecisionLatencyMs += Math.max(0, event.latencyMs);
  if (event.kind === "accepted") {
    entry.totalConfidence += event.confidence;
    increment(entry.selected, event.model);
  }
  if (event.kind === "fallback") increment(entry.fallbackReasons, event.reason);
  entries.set(name, entry);
}

export function getDecisionMetrics(name: string): DecisionMetrics | undefined {
  const entry = entries.get(name);
  return (
    entry && {
      ...entry,
      selected: { ...entry.selected },
      ...(entry.taskIntelligenceStatuses && { taskIntelligenceStatuses: { ...entry.taskIntelligenceStatuses } }),
      ...(entry.taskIntelligencePhases && { taskIntelligencePhases: { ...entry.taskIntelligencePhases } }),
      fallbackReasons: { ...entry.fallbackReasons },
      ...(entry.rejectedChoices && { rejectedChoices: { ...entry.rejectedChoices } }),
      ...(entry.phases && { phases: { ...entry.phases } }),
      ...(entry.latestActivities && { latestActivities: { ...entry.latestActivities } }),
      ...(entry.phaseSources && { phaseSources: { ...entry.phaseSources } }),
      ...(entry.phaseConfidence && { phaseConfidence: { ...entry.phaseConfidence } }),
      ...(entry.unknownPhaseReasons && { unknownPhaseReasons: { ...entry.unknownPhaseReasons } }),
      ...(entry.activityReasons && { activityReasons: { ...entry.activityReasons } }),
      ...(entry.recentUnknownActivityReasons && {
        recentUnknownActivityReasons: { ...entry.recentUnknownActivityReasons },
      }),
      ...(entry.executedByPhase && { executedByPhase: { ...entry.executedByPhase } }),
    }
  );
}

export function resetDecisionMetrics(name?: string): void {
  if (name === undefined) entries.clear();
  else entries.delete(name);
}

export function decisionMetricNames(): string[] {
  return [...entries.keys()];
}
