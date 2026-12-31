/** Request-local evidence sent directly to native Choice. No model call or raw tool transcript. */
import { MAX_DECISION_STATE_CHARS, type DecisionUserTurn } from "./menu.ts";
import type { TaskPhaseSignal } from "./taskPhase.ts";
import { collectTaskEvidence } from "./taskIntelligenceEvidence.ts";

const MAX_RECENT_ITEMS = 24;
const MAX_PROGRESS_ITEMS = 3;
const MAX_PROGRESS_CHARS = 640;
const MAX_GOAL_CHARS = 5500;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

// Only recent visible progress, not reasoning, system instructions, commands,
// raw tool results or credentials. Drop suspicious excerpts entirely; this
// filter does not guarantee arbitrary free text is fully anonymized.
function visibleProgress(item: Record<string, unknown>): string | undefined {
  if (item.role !== "assistant" || (item.type !== undefined && item.type !== "message") ||
      (item.channel !== undefined && item.channel !== "commentary" && item.channel !== "final")) return;
  const content = item.content;
  const parts = typeof content === "string" ? [content] : Array.isArray(content)
    ? content.slice(-8).flatMap((part) => {
        const value = record(part);
        return (value.type === "text" || value.type === "output_text") &&
          typeof value.text === "string" ? [value.text] : [];
      }) : [];
  if (!parts.length || parts.some((part) => part.length > 4096)) return;
  const text = parts.join("\n");
  if (/[\x00-\x08\x0b-\x1f]|(?:api[_ -]?key|password|passwd|secret|access[_ -]?token|refresh[_ -]?token|authorization|bearer|credential|private[_ -]?key|connection[_ -]?string|cookie)\s*[:=]|\b(?:sk-(?:proj-)?[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|AKIA[A-Z0-9]{16}|eyJ[a-zA-Z0-9_-]{15,}\.[a-zA-Z0-9_-]{8,})\b|-----BEGIN [A-Z ]+PRIVATE KEY-----|https?:\/\/[^/\s]+:[^/\s]+@|(?:<analysis>|<thinking>|<reasoning>)/i.test(text)) return;
  const cleaned = text.replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)/g, " ")
    .replace(/\x60[^\x60\n]*\x60/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, MAX_PROGRESS_CHARS) : undefined;
}

/** Closed vocabulary: send error indicators, never matching text, IDs or output. */
const OUTCOME_INDICATORS = [
  ["test_failure", /\b(?:tests? failed|failing tests?|assertionerror|assertion failed)\b/i],
  ["type_error", /\b(?:typeerror|TS\d{4}|type check failed)\b/i],
  ["syntax_error", /\b(?:syntaxerror|syntax error|parse error)\b/i],
  ["permission_denied", /\b(?:permission denied|access denied|EACCES|EPERM)\b/i],
  ["timeout", /\b(?:ETIMEDOUT|timed out|timeout error)\b/i],
  ["rate_limit", /\b(?:rate limit exceeded|quota exhausted|HTTP 429)\b/i],
  ["missing_dependency", /\b(?:MODULE_NOT_FOUND|cannot find module|command not found|ENOENT)\b/i],
  ["merge_conflict", /\b(?:merge conflict|CONFLICT \(content\))\b/i],
  ["build_failure", /\b(?:build failed|compilation failed)\b/i],
  ["network_error", /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|network error)\b/i],
] as const;

function collectOutcomeIndicators(value: unknown, found: Set<string>): void {
  if (typeof value !== "string") return;
  const text = value.length > 4096 ? value.slice(0, 2048) + "\n" + value.slice(-2048) : value;
  for (const [label, pattern] of OUTCOME_INDICATORS) {
    if (pattern.test(text)) found.add(label);
  }
}

export function buildNativeAgentState(
  body: unknown, turn: DecisionUserTurn, phase?: TaskPhaseSignal
): string {
  if (!turn.continuation) return turn.state;
  try {
    const items = record(body)[turn.source];
    if (!Array.isArray(items)) return turn.state;
    const evidence = collectTaskEvidence(body, turn, phase);
    const progress: string[] = [];
    const indicators = new Set<string>();
    let latestResultBatch = true;
    for (let i = items.length - 1; i > turn.index && i >= items.length - MAX_RECENT_ITEMS; i--) {
      const item = record(items[i]);
      if (progress.length < MAX_PROGRESS_ITEMS) {
        const text = visibleProgress(item);
        if (text && !progress.includes(text)) progress.push(text);
      }
      if (!latestResultBatch) continue;
      if (item.role === "tool" || item.role === "function" ||
          (typeof item.type === "string" && item.type.endsWith("_call_output"))) {
        collectOutcomeIndicators(item.output ?? item.content, indicators);
      } else if (item.role === "user" && Array.isArray(item.content)) {
        const results = item.content.slice(-16).map(record).filter((part) => part.type === "tool_result");
        if (!results.length) { latestResultBatch = false; continue; }
        for (const result of results) {
          collectOutcomeIndicators(result.content, indicators);
          if (Array.isArray(result.content)) {
            for (const part of result.content.slice(-8).map(record)) {
              if (part.type === "text") collectOutcomeIndicators(part.text, indicators);
            }
          }
        }
      } else {
        latestResultBatch = false;
      }
    }
    const recent = evidence.recent.map((batch) => batch.filter((kind) =>
      kind !== "unknown" && kind !== "routine" && kind !== "mixed"));
    const shellFamilies = evidence.shellFamilies.filter((family) => family !== "opaque");
    const observed = evidence.observedPhaseTrusted && evidence.observedPhase !== "unknown"
      ? evidence.observedPhase : undefined;
    if (!progress.length && !recent.some((batch) => batch.length) && !shellFamilies.length &&
        !observed && !evidence.reportedErrors && !evidence.reportedSuccesses && !indicators.size) return turn.state;
    const direct = {
      continuation: true,
      ...(observed && { observedPhase: observed }),
      recentActivitiesNewestFirst: recent,
      shellFamilies,
      visibleAgentProgressNewestFirst: progress,
      latestToolBatch: {
        reportedErrors: evidence.reportedErrors,
        reportedSuccesses: evidence.reportedSuccesses,
        matchedErrorIndicators: [...indicators],
      },
      historyTruncated: evidence.historyTruncated || items.length - turn.index - 1 > MAX_RECENT_ITEMS,
    };
    let goal = turn.state.slice(0, MAX_GOAL_CHARS);
    for (;;) {
      const state = JSON.stringify({ humanGoal: goal, goalTruncated: goal.length < turn.state.length, agentEvidence: direct });
      if (state.length <= MAX_DECISION_STATE_CHARS) return state;
      if (goal.length > 1000) { goal = goal.slice(0, Math.max(1000, goal.length - 512)); continue; }
      if (progress.length) { progress.pop(); continue; }
      return turn.state;
    }
  } catch {
    return turn.state;
  }
}
