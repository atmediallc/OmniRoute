/** Request-local evidence sent directly to native Choice. No model call or raw tool transcript. */
import { MAX_DECISION_STATE_CHARS, type DecisionUserTurn } from "./menu.ts";
import type { TaskPhaseSignal } from "./taskPhase.ts";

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
  if (/\b(?:bearer\s+\S+|(?:password|secret|credential|token|api key)\s+is\s+\S+)|(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@)|<\/?(?:system|developer|tool_result|tool_output|function_call|analysis|thinking|reasoning)\b/i.test(text)) return;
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
  // Common successful summaries must not be mistaken for failures.
  const withoutZeroFailures = text.replace(/\b(?:0|zero|no)\s+tests?\s+failed\b|\btests?\s+failed\s*[:=]\s*0\b/gi, "");
  for (const [label, pattern] of OUTCOME_INDICATORS) {
    if (!found.has(label) && pattern.test(label === "test_failure" ? withoutZeroFailures : text)) found.add(label);
  }
}

/** Parse only explicit result metadata and bounded text error indicators. */
function inspectToolResult(
  item: Record<string, unknown>, indicators: Set<string>
): "error" | "completed" | undefined {
  const output = item.output ?? item.content;
  collectOutcomeIndicators(output, indicators);
  // Responses shell results can be an array of stdout/stderr/outcome objects.
  // Inspect only bounded protocol fields; never stringify arbitrary tool data.
  const parts = Array.isArray(output) ? output.slice(-8).map(record) : [record(output)];
  let failed = false;
  let completed = false;
  for (const part of [item, ...parts]) {
    if (part !== item) {
      for (const key of ["stdout", "stderr", "text", "output"] as const)
        collectOutcomeIndicators(part[key], indicators);
    }
    const outcome = record(part.outcome);
    const exit = part.exit_code ?? part.exitCode ?? outcome.exit_code ?? outcome.exitCode;
    const hasExit = typeof exit === "number" && Number.isSafeInteger(exit);
    failed ||= part.is_error === true || part.status === "failed" || part.status === "error" ||
      outcome.type === "timeout" || (hasExit && exit !== 0);
    completed ||= part.is_error === false || part.status === "completed" || (hasExit && exit === 0);
  }
  if (failed) return "error";
  if (completed) return "completed";
}

export function buildNativeAgentState(
  body: unknown, turn: DecisionUserTurn, phase?: TaskPhaseSignal
): string {
  if (!turn.continuation) return turn.state;
  try {
    const items = record(body)[turn.source];
    if (!Array.isArray(items)) return turn.state;
    // Phase analysis already produced bounded activity labels. Do not scan
    // the latest tool-result batch again through the retired auxiliary path.
    const progress: string[] = [];
    const indicators = new Set<string>();
    let latestResultBatch = true;
    let reportedErrors = 0;
    let reportedSuccesses = 0;
    const inspect = (item: Record<string, unknown>) => {
      const outcome = inspectToolResult(item, indicators);
      if (outcome === "error") reportedErrors++;
      if (outcome === "completed") reportedSuccesses++;
    };
    for (let i = items.length - 1; i > turn.index && i >= items.length - MAX_RECENT_ITEMS; i--) {
      const item = record(items[i]);
      if (progress.length < MAX_PROGRESS_ITEMS) {
        const text = visibleProgress(item);
        if (text && !progress.includes(text)) progress.push(text);
      }
      if (!latestResultBatch) continue;
      if (item.role === "tool" || item.role === "function" ||
          (typeof item.type === "string" && item.type.endsWith("_call_output"))) {
        inspect(item);
      } else if (item.role === "user" && Array.isArray(item.content)) {
        const results = item.content.slice(-16).map(record).filter((part) => part.type === "tool_result");
        if (!results.length) { latestResultBatch = false; continue; }
        for (const result of results) inspect(result);
      } else {
        latestResultBatch = false;
      }
    }
    // Preserve routine work and partial/mixed evidence. Unknown alone is
    // neutral, but a mixed batch must not look like an entirely classified one.
    const recent = (phase?.recentActivities ?? []).slice(0, 4).map((batch) => {
      const recognized = [...new Set(batch.filter((kind) => kind !== "administrative"))].slice(0, 10);
      return recognized.some((kind) => kind !== "unknown") ? recognized : [];
    });
    const shellFamilies = (phase?.recentShellFamilies ?? []).slice(0, 7)
      .filter((family) => family !== "opaque");
    const activity = phase?.activity;
    const observed = activity?.source === "observed" && activity.confidence !== "low" &&
      !activity.unknownReason && phase?.phase !== "unknown" &&
      (activity.latestActivity === phase?.phase || activity.latestActivity === "mixed")
      ? phase?.phase : undefined;
    if (!progress.length && !recent.some((batch) => batch.length) && !shellFamilies.length &&
        !observed && !reportedErrors && !reportedSuccesses && !indicators.size) return turn.state;
    const direct = {
      continuation: true,
      ...(observed && { observedPhase: observed }),
      recentActivitiesNewestFirst: recent,
      shellFamilies,
      visibleAgentProgressNewestFirst: progress,
      latestToolBatch: {
        reportedErrors,
        reportedSuccesses,
        matchedErrorIndicators: [...indicators],
      },
      historyTruncated: Boolean(phase?.activity?.historyTruncated) || items.length - turn.index - 1 > MAX_RECENT_ITEMS,
    };
    const originalClipped = turn.stateTruncated === true || Boolean(turn.fullStateDigest);
    const maxGoal = Math.min(turn.state.length, MAX_GOAL_CHARS);
    const encodeGoal = (budget: number) => {
      if (budget >= turn.state.length) return JSON.stringify(turn.state);
      const tail = Math.floor(budget / 3);
      const end = tail > 0 ? turn.state.slice(-tail) : "";
      return JSON.stringify(turn.state.slice(0, budget - tail) + "\n[omitted]\n" + end);
    };
    // Serialize evidence once on the common path. For pathological escaping,
    // search only the goal's encoded size, not the complete state repeatedly.
    for (;;) {
      const suffix = ',"agentEvidence":' + JSON.stringify(direct) + "}";
      const prefix = '{"humanGoal":';
      const pack = (goal: string, clipped: boolean) =>
        prefix + goal + ',"goalTruncated":' + String(originalClipped || clipped) + suffix;
      const full = pack(encodeGoal(maxGoal), maxGoal < turn.state.length);
      if (full.length <= MAX_DECISION_STATE_CHARS) return full;
      const minimum = Math.min(maxGoal, 1000);
      let low = minimum;
      let high = maxGoal - 1;
      let best: string | undefined;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const candidate = pack(encodeGoal(mid), true);
        if (candidate.length <= MAX_DECISION_STATE_CHARS) {
          best = candidate;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      if (best !== undefined) return best;
      if (!progress.length) return turn.state;
      progress.pop(); // Oldest visible progress first.
    }
  } catch {
    return turn.state;
  }
}
