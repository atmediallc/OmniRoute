/**
 * Local, bounded routing signals. Never transmit tool names, arguments, outputs,
 * assistant text or reasoning. Unknown/mixed operations remain unclassified.
 */
import { extractDecisionUserTurn, type DecisionUserTurn } from "./menu.ts";

export type TaskPhase =
  | "research" | "architecture" | "planning" | "implementation"
  | "debugging" | "testing" | "review" | "routine" | "unknown";

export interface TaskPhaseSignal {
  phase: TaskPhase;
  /** Local cache epoch: distinguishes a return to a previously used phase. */
  boundary: number;
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  return value && typeof value === "object" ? value as RecordValue : {};
}

export function classifyTaskPhase(text: string): TaskPhase {
  const value = text.slice(0, 8000);
  if (/\b(architect(?:ure|ural)?|trade[- ]offs?|arquitectura|decisiones? t[eé]cnicas?|design decision)\b/i.test(value)) return "architecture";
  if (/\b(plan(?:ning)?|planifica(?:r|ci[oó]n)?|diseña un plan|implementation plan)\b/i.test(value)) return "planning";
  if (/\b(debug(?:ging)?|diagnos(?:e|is|tic[ao]r?)|root cause|causa ra[ií]z|race condition|condici[oó]n de carrera)\b/i.test(value)) return "debugging";
  if (/\b(review|audit(?:a|ar|or[ií]a)?|revisa(?:r)?|code review)\b/i.test(value)) return "review";
  if (/\b(research|investig(?:a|ar|ate|aci[oó]n)|inventory|inventario|explore|explora)\b/i.test(value)) return "research";
  if (/\b(implement(?:a|ar|ation)?|refactor(?:ing|iza)?|migrat(?:e|ion)|migra(?:r)?|build|develop|desarrolla|fix|corrige|crea)\b/i.test(value)) return "implementation";
  if (/\b(test(?:ing|s)?|pruebas?|verifica(?:r)?|validate|typecheck|lint)\b/i.test(value)) return "testing";
  if (/\b(commit|push|format(?:ting)?|formatea|rename|renombra)\b/i.test(value)) return "routine";
  return "unknown";
}

function toolPhase(raw: unknown): TaskPhase {
  const call = record(raw);
  const fn = record(call.function);
  const name = typeof (fn.name ?? call.name) === "string"
    ? String(fn.name ?? call.name).toLowerCase() : "";
  if (/^(read|glob|grep|read_file|list_files|search_files|websearch|webfetch)$/.test(name)) return "research";
  if (/^(edit|write|multiedit|apply_patch|write_file|edit_file|replace_in_file)$/.test(name)) return "implementation";
  if (/^(test|run_tests|run_test)$/.test(name)) return "testing";
  if (/^(plan|enterplanmode|exitplanmode)$/.test(name)) return "planning";
  if (/^(bash|shell|exec_command|run_shell|terminal)$/.test(name)) {
    // Inspect only a bounded local prefix; do not log or return it.
    let args = call.input ?? call.arguments ?? fn.arguments;
    if (typeof args === "string" && args.length <= 4096) {
      try { args = JSON.parse(args); } catch { return "unknown"; }
    }
    const command = record(args).command ?? record(args).cmd;
    if (typeof command !== "string") return "unknown";
    const prefix = command.slice(0, 160).trim();
    if (/[;&|\n]/.test(prefix)) return "unknown";
    if (/^(?:npm|pnpm|bun|yarn)\s+(?:run\s+)?(?:test|typecheck|lint)(?:\s|$)|^(?:pytest|vitest|tsc|cargo test|go test)\b/.test(prefix)) return "testing";
    if (/^git\s+(?:commit|push|status|add)\b/.test(prefix)) return "routine";
    if (/^git\s+(?:diff|show)\b/.test(prefix)) return "review";
    if (/^(?:rg|grep|ls|cat|find|git log)\b/.test(prefix)) return "research";
  }
  return "unknown";
}

function phasesForMessage(value: unknown): TaskPhase[] {
  const item = record(value);
  const calls: unknown[] = [];
  if (item.role === "assistant") {
    if (Array.isArray(item.tool_calls)) calls.push(...item.tool_calls.slice(0, 32));
    if (Array.isArray(item.content)) {
      calls.push(...item.content.slice(0, 64).filter((p) => record(p).type === "tool_use"));
    }
    if (item.function_call) calls.push(item.function_call);
  } else if (item.type === "function_call" || item.type === "custom_tool_call") {
    calls.push(item);
  }
  return calls.map(toolPhase);
}

export function analyzeTaskPhase(body: unknown, turn = extractDecisionUserTurn(body)): TaskPhaseSignal {
  if (!turn) return { phase: "unknown", boundary: -1 };
  let phase = classifyTaskPhase(turn.state);
  let boundary = turn.index;
  if (!turn.continuation) return { phase, boundary };
  const items = record(body)[turn.source];
  if (!Array.isArray(items)) return { phase, boundary };
  // Bounded scan; conservative misses are preferable to stale decisions.
  const start = Math.max(turn.index + 1, items.length - 256);
  if (start > turn.index + 1) { phase = "unknown"; boundary = start; }
  for (let i = start; i < items.length; i++) {
    const phases = phasesForMessage(items[i]);
    if (!phases.length) continue;
    const next = phases.every((p) => p === phases[0]) ? phases[0] : "unknown";
    // Reading files during planning is not itself a transition to implementation.
    if (next === "research" && (phase === "architecture" || phase === "planning")) continue;
    if (next !== phase) { phase = next; boundary = i; }
  }
  return { phase, boundary };
}

/** Synthetic local classifier input, not a new external prompt. */
export function phaseComplexityText(turn: DecisionUserTurn, signal: TaskPhaseSignal): string {
  if (!turn.continuation || signal.phase === "unknown" || signal.boundary === turn.index) return turn.state;
  // Tool names alone cannot establish difficulty. Narrow only routine operations.
  if (signal.phase === "routine") return "routine repository operation";
  if (signal.phase === "testing") return "run existing tests and verify results";
  return turn.state;
}
