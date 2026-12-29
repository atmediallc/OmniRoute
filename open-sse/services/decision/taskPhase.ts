/**
 * Local, bounded routing signals. Never transmit tool names, arguments, outputs,
 * assistant text or reasoning. Unknown/mixed operations remain unclassified.
 */
import { extractDecisionUserTurn } from "./menu.ts";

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

export interface TaskPhaseSignal {
  phase: TaskPhase;
  /** Local cache epoch: distinguishes a return to a previously used phase. */
  boundary: number;
  /** Earlier recognized activity in this human turn; never implies the next action. */
  lastKnownPhase?: Exclude<TaskPhase, "unknown">;
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  return value && typeof value === "object" ? (value as RecordValue) : {};
}

export function classifyTaskPhase(text: string): TaskPhase {
  const value = text.slice(0, 8000);
  if (
    /\b(architect(?:ure|ural)?|trade[- ]offs?|arquitectura|decisiones? t[eé]cnicas?|design decision)\b/i.test(
      value
    )
  )
    return "architecture";
  if (/\b(plan(?:ning)?|planifica(?:r|ci[oó]n)?|diseña un plan|implementation plan)\b/i.test(value))
    return "planning";
  if (
    /\b(debug(?:ging)?|diagnos(?:e|is|tic[ao]r?)|root cause|causa ra[ií]z|race condition|condici[oó]n de carrera)\b/i.test(
      value
    )
  )
    return "debugging";
  if (/\b(review|audit(?:a|ar|or[ií]a)?|revisa(?:r)?|code review)\b/i.test(value)) return "review";
  if (
    /\b(research|investig(?:a|ar|ate|aci[oó]n)|inventory|inventario|explore|explora)\b/i.test(value)
  )
    return "research";
  if (
    /\b(implement(?:a|ar|ation)?|refactor(?:ing|iza)?|migrat(?:e|ion)|migra(?:r)?|build|develop|desarrolla|fix|corrige|crea)\b/i.test(
      value
    )
  )
    return "implementation";
  if (/\b(test(?:ing|s)?|pruebas?|verifica(?:r)?|validate|typecheck|lint)\b/i.test(value))
    return "testing";
  if (/\b(commit|push|format(?:ting)?|formatea|rename|renombra)\b/i.test(value)) return "routine";
  return "unknown";
}

/** Split only simple, unambiguous shell lists. This is a classifier, never a shell. */
function classifyShellActivity(command: string): TaskPhase {
  if (command.length > 4096 || /[\x00\x60<>]/.test(command) || command.includes("$(")) {
    return "unknown";
  }
  const segments: string[] = [];
  let quote = "";
  let start = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      if (i + 1 >= command.length || /[\r\n]/.test(command[i + 1])) return "unknown";
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" || ch === "(" || ch === ")" || ch === "{" || ch === "}") return "unknown";
    if (ch === "&" && command[i + 1] !== "&") return "unknown";
    if (ch === "|" && command[i + 1] === "|") return "unknown";
    if (ch === ";" || ch === "\n" || ch === "\r" || ch === "|" || ch === "&") {
      const segment = command.slice(start, i).trim();
      if (!segment || segments.length >= 15) return "unknown";
      segments.push(segment);
      if (ch === "&") i++;
      start = i + 1;
    }
  }
  if (quote) return "unknown";
  const tail = command.slice(start).trim();
  if (!tail) return "unknown";
  segments.push(tail);

  const phases: TaskPhase[] = [];
  for (const segment of segments) {
    // A working-directory change is setup, not evidence of implementation.
    if (/^cd\s+/.test(segment) && segments.length > 1 && phases.length === 0) continue;
    if (/^(?:npm|pnpm|bun|yarn)\s+(?:run\s+)?(?:test|typecheck|lint)(?::[a-zA-Z0-9_-]+)*(?:\s|$)|^(?:pytest|vitest|tsc|cargo test|go test)\b/.test(segment)) {
      phases.push("testing");
    } else if (/^git\s+status\b/.test(segment)) {
      phases.push("routine");
    } else if (/^git\s+(?:diff|show)\b/.test(segment)) {
      phases.push("review");
    } else if (/^(?:rg|grep|ls|cat|find|pwd|head|tail|wc|git (?:log|ls-files|rev-parse|grep)|sed\s+-n)\b/.test(segment)) {
      // find can execute arbitrary commands; only its read-only forms qualify.
      phases.push(/^find\b.*(?:-exec(?:dir)?|-delete|-ok(?:dir)?)(?:\s|$)/.test(segment) ? "unknown" : "research");
    } else {
      phases.push("unknown");
    }
  }
  return phases.length && phases.every((p) => p === phases[0]) ? phases[0] : "unknown";
}

function toolPhase(raw: unknown): TaskPhase {
  const call = record(raw);
  const fn = record(call.function);
  const name =
    typeof (fn.name ?? call.name) === "string"
      ? String(fn.name ?? call.name).toLowerCase().split(".").pop() ?? ""
      : "";
  // Claude Code exposes MCP tools as mcp__<server>__<tool>. Use the
  // operation name locally; never forward the server, tool identity or arguments.
  const operation = name.startsWith("mcp__") ? (name.split("__").pop() ?? "") : name;
  if (
    /^(read|glob|grep|ls|read_file|read_multiple_files|list_files|list_directory|search_files|websearch|webfetch|web_search|web_fetch)$/.test(operation)
  ) return "research";
  if (
    /^(edit|write|multiedit|notebookedit|apply_patch|write_file|edit_file|replace_in_file|str_replace)$/.test(operation)
  ) return "implementation";
  if (/^(test|run_tests|run_test)$/.test(operation)) return "testing";
  if (
    /^(plan|update_plan|enterplanmode|exitplanmode|todowrite|taskcreate|taskupdate|tasklist|taskget)$/.test(operation)
  ) return "planning";
  if (/^(bash|shell|shell_command|exec_command|run_shell|terminal)$/.test(operation)) {
    // Inspect only a bounded local prefix; do not log or return it.
    let args = call.input ?? call.arguments ?? fn.arguments;
    if (typeof args === "string" && args.length <= 4096) {
      try {
        args = JSON.parse(args);
      } catch {
        return "unknown";
      }
    }
    const command = record(args).command ?? record(args).cmd;
    if (typeof command !== "string") return "unknown";
    return classifyShellActivity(command);
  }
  return "unknown";
}

function phasesForMessage(value: unknown): TaskPhase[] {
  const item = record(value);
  const calls: unknown[] = [];
  if (item.type === "function_call" || item.type === "custom_tool_call") {
    calls.push(item);
  } else if (item.role === "assistant") {
    if (Array.isArray(item.tool_calls)) calls.push(...item.tool_calls.slice(0, 32));
    if (Array.isArray(item.content)) {
      calls.push(...item.content.slice(0, 64).filter((p) => record(p).type === "tool_use"));
    }
    if (item.function_call) calls.push(item.function_call);
  } else if (item.type === "apply_patch_call") {
    return ["implementation"];
  } else if (item.type === "shell_call" || item.type === "local_shell_call") {
    // Native Responses shell arguments have a different envelope. Inspect a
    // single command locally; mixed commands are deliberately unknown.
    const action = record(item.action);
    const commands = action.commands;
    if (Array.isArray(commands) && commands.length === 1 && typeof commands[0] === "string")
      return [toolPhase({ name: "shell", input: { command: commands[0] } })];
    if (
      Array.isArray(action.command) &&
      action.command.length > 0 &&
      action.command.length <= 64 &&
      action.command.every((part) => typeof part === "string" && part.length <= 160)
    )
      return [toolPhase({ name: "shell", input: { command: action.command.join(" ") } })];
    return ["unknown"];
  } else if (item.type === "computer_call") {
    return ["unknown"];
  }
  return calls.map(toolPhase);
}

export function analyzeTaskPhase(
  body: unknown,
  turn = extractDecisionUserTurn(body),
  latestActivity = false
): TaskPhaseSignal {
  if (!turn) return { phase: "unknown", boundary: -1 };
  let phase = classifyTaskPhase(turn.state);
  let boundary = turn.index;
  let lastKnownPhase: Exclude<TaskPhase, "unknown"> | undefined;
  if (!turn.continuation) return { phase, boundary };
  const items = record(body)[turn.source];
  if (!Array.isArray(items)) return { phase, boundary };
  // Bounded scan; conservative misses are preferable to stale decisions.
  const start = Math.max(turn.index + 1, items.length - 256);
  if (start > turn.index + 1) {
    phase = "unknown";
    boundary = start;
  }
  for (let i = start; i < items.length; i++) {
    const phases = phasesForMessage(items[i]);
    if (!phases.length) continue;
    const next = phases.every((p) => p === phases[0]) ? phases[0] : "unknown";
    // Reading files during planning is not itself a transition to implementation.
    if (!latestActivity && next === "research" && (phase === "architecture" || phase === "planning")) continue;
    if (next !== "unknown") lastKnownPhase = next;
    if (next !== phase) {
      phase = next;
      boundary = i;
    }
  }
  return {
    phase,
    boundary,
    ...(latestActivity && phase === "unknown" && lastKnownPhase ? { lastKnownPhase } : {}),
  };
}
