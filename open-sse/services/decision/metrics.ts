/** Bounded, process-local semantic decision counters; no prompts or account identities. */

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
}

type Event =
  | { kind: "fresh"; latencyMs: number }
  | { kind: "accepted"; model: string; confidence: number }
  | { kind: "fallback"; reason: string }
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
  const entry = entries.get(name) ?? {
    fresh: 0, coalesced: 0, reused: 0, accepted: 0, fallback: 0, recovery: 0,
    matchedExecutions: 0, changedExecutions: 0,
    totalDecisionLatencyMs: 0, totalConfidence: 0,
    selected: Object.create(null) as Record<string, number>,
    fallbackReasons: Object.create(null) as Record<string, number>,
  };
  entry[event.kind]++;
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
  return entry && { ...entry, selected: { ...entry.selected }, fallbackReasons: { ...entry.fallbackReasons } };
}

export function resetDecisionMetrics(name?: string): void {
  if (name === undefined) entries.clear();
  else entries.delete(name);
}

export function decisionMetricNames(): string[] {
  return [...entries.keys()];
}
