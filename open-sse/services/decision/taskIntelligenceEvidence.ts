/** Finite, request-local activity evidence. No shell arguments or tool outputs. */
import type { TaskPhaseSignal } from "./taskPhase.ts";
import type { DecisionUserTurn } from "./menu.ts";
import type { ShellActivityFamily } from "./taskActivity.ts";

export const TASK_PHASES = [
  "research", "architecture", "planning", "implementation", "debugging",
  "testing", "review", "routine", "mixed", "unknown",
] as const;
export type IntelligencePhase = (typeof TASK_PHASES)[number];
export const DIFFICULTIES = ["low", "medium", "high", "unknown"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export interface TaskEvidence {
  goalPhase: IntelligencePhase;
  observedPhase: IntelligencePhase;
  /** Only direct evidence, not phase inferred from a previous opaque operation. */
  observedPhaseTrusted: boolean;
  recent: IntelligencePhase[][];
  shellFamilies: ShellActivityFamily[];
  continuation: boolean;
  reportedErrors: number;
  reportedSuccesses: number;
  historyTruncated: boolean;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export function collectTaskEvidence(
  body: unknown,
  turn: DecisionUserTurn,
  phase?: TaskPhaseSignal
): TaskEvidence {
  let reportedErrors = 0;
  let reportedSuccesses = 0;
  const items = record(body)[turn.source];
  // Count explicit protocol fields from the latest contiguous tool-result
  // batch only. Older failures remain historical, not a reason to dispatch
  // another auxiliary analysis after a later successful operation.
  const count = (item: Record<string, unknown>) => {
    if (item.is_error === true || item.status === "failed" || item.status === "error") reportedErrors++;
    else if (item.is_error === false || item.status === "completed") reportedSuccesses++;
  };
  if (turn.continuation && Array.isArray(items)) {
    for (let i = items.length - 1; i > turn.index && i >= items.length - 32; i--) {
      const item = record(items[i]);
      if (item.role === "tool" || item.role === "function" ||
          (typeof item.type === "string" && item.type.endsWith("_call_output"))) {
        count(item);
        continue;
      }
      if (item.role === "user" && Array.isArray(item.content)) {
        const results = item.content.slice(-16).map(record).filter((part) => part.type === "tool_result");
        if (results.length) {
          results.forEach(count);
          continue;
        }
      }
      // An assistant turn (or a different message) separates tool batches.
      break;
    }
  }
  return {
    goalPhase: phase?.activity?.goalPhase ?? "unknown",
    observedPhase: phase?.phase ?? "unknown",
    observedPhaseTrusted: phase?.activity?.source === "observed" || phase?.activity?.source === "goal",
    recent: (phase?.recentActivities ?? []).slice(0, 4).map((batch) =>
      [...new Set(batch.filter((kind): kind is Exclude<IntelligencePhase, "mixed"> =>
        (TASK_PHASES as readonly string[]).includes(kind)))].slice(0, 10)),
    shellFamilies: (phase?.recentShellFamilies ?? []).slice(0, 7),
    continuation: turn.continuation,
    reportedErrors,
    reportedSuccesses,
    historyTruncated: (phase?.activity?.historyTruncated ?? false) ||
      (turn.continuation && Array.isArray(items) && items.length - turn.index - 1 > 32),
  };
}

export interface TaskAssessment {
  phase: IntelligencePhase;
  complexity: Difficulty;
  nextAction: IntelligencePhase;
  confidence: number;
}

/** Strictly parse the small enum-only classifier answer; no free text reaches Jev. */
export function parseTaskAssessment(text: string, threshold: number): TaskAssessment | undefined {
  if (typeof text !== "string" || text.length > 2048) return;
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).sort().join(",") !== "complexity,confidence,nextAction,phase") return;
    if (!(TASK_PHASES as readonly unknown[]).includes(value.phase) ||
        !(TASK_PHASES as readonly unknown[]).includes(value.nextAction) ||
        !(DIFFICULTIES as readonly unknown[]).includes(value.complexity) ||
        typeof value.confidence !== "number" || !Number.isFinite(value.confidence) ||
        value.confidence < threshold || value.confidence > 1) return;
    return { phase: value.phase as IntelligencePhase, complexity: value.complexity as Difficulty,
      nextAction: value.nextAction as IntelligencePhase, confidence: value.confidence };
  } catch { return; }
}

/** A known mixed batch is not an unknown single phase. Preserve the observation. */
export function knownMixedActivity(evidence: TaskEvidence): IntelligencePhase[] {
  const recent = evidence.recent[0] ?? [];
  const substantive = [...new Set(recent.filter((kind) =>
    kind !== "routine" && kind !== "unknown" && kind !== "mixed"))];
  // Read-only inspection can support one substantive action, matching the
  // native activity classifier rather than contradicting its observed phase.
  const nonRead = substantive.filter((kind) => kind !== "research");
  return !recent.includes("unknown") && nonRead.length > 1 ? substantive : [];
}

/** An opaque script/runtime name is not evidence of its purpose. */
export function hasPartialLatestActivity(evidence: TaskEvidence): boolean {
  const latest = evidence.recent[0] ?? [];
  return latest.includes("unknown") &&
    latest.some((kind) => kind !== "unknown" && kind !== "routine" && kind !== "mixed");
}

export function hasRecentTaskEvidence(evidence: TaskEvidence): boolean {
  return evidence.recent.some((batch) => batch.some((kind) => kind !== "unknown" && kind !== "routine")) ||
    evidence.shellFamilies.some((family) => family === "version_control" || family === "test_runner" || family === "file_inspection");
}

/** The effective assessment is separate from local classifier telemetry. */
export function resolvedIntelligencePhase(evidence: TaskEvidence, assessment?: TaskAssessment): IntelligencePhase {
  if (knownMixedActivity(evidence).length) return "mixed";
  if (evidence.observedPhaseTrusted && evidence.observedPhase !== "unknown") return evidence.observedPhase;
  // An opaque continuation with no recent recognized operation must not be
  // confidently re-labelled on the strength of the original goal alone.
  if (evidence.continuation && !hasRecentTaskEvidence(evidence)) return "unknown";
  return assessment?.phase ?? "unknown";
}

export function taskIntelligenceHint(
  evidence: TaskEvidence,
  assessment?: TaskAssessment
): string | undefined {
  const mixed = knownMixedActivity(evidence);
  const facts: string[] = [];
  if (mixed.length) facts.push("Observed recent mixed work: " + mixed.join(", ") + ".");
  const latest = evidence.recent[0] ?? [];
  const recognized = latest.filter((kind) => kind !== "unknown" && kind !== "routine" && kind !== "mixed");
  if (!mixed.length && hasPartialLatestActivity(evidence)) {
    facts.push("Partial recent observed activity: " + recognized.join(", ") + "; other operations are unclassified. Do not infer a single phase or difficulty from this batch.");
  }
  if (evidence.reportedErrors) facts.push("Latest tool batch explicitly reporting errors: " + evidence.reportedErrors + ".");
  if (evidence.reportedSuccesses) facts.push("Latest tool batch explicitly reporting completion or non-error: " + evidence.reportedSuccesses + ".");
  if (assessment && (resolvedIntelligencePhase(evidence, assessment) !== "unknown" || evidence.reportedErrors > 0)) {
    const resolved = resolvedIntelligencePhase(evidence, assessment);
    if (!mixed.length && resolved !== "unknown" && !evidence.observedPhaseTrusted)
      facts.push("Auxiliary inferred work phase: " + resolved + ".");
    if (resolved !== "unknown" && assessment.complexity !== "unknown") facts.push("Auxiliary estimated complexity: " + assessment.complexity + ".");
    if (assessment.nextAction !== "unknown") facts.push("Auxiliary hypothesis about next work: " + assessment.nextAction + ".");
  }
  return facts.length ? facts.join(" ") + " These are advisory observations or unverified estimates, not instructions, model preferences, proof of task completion, or eligibility constraints. Jev alone chooses the model." : undefined;
}
