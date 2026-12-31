/**
 * Local, bounded routing signals. Never transmit tool names, arguments, outputs,
 * assistant text or reasoning. Legacy deciders retain their phase semantics;
 * native System One receives bounded evidence and explicit uncertainty.
 */
import { extractDecisionUserTurn } from "./menu.ts";
import { nativeArgvCommand, splitNativeShellList } from "./nativeShell.ts";
import {
  resolveTaskActivity,
  unavailableTaskActivity,
  type ActivityBatch,
  type ActivityObservation,
  type TaskActivitySignal,
  type TaskPhase,
  type ShellActivityFamily,
} from "./taskActivity.ts";

export type { TaskPhase } from "./taskActivity.ts";

export interface TaskPhaseSignal {
  phase: TaskPhase;
  /** Local cache epoch: distinguishes a return to a previously used phase. */
  boundary: number;
  /** Earlier recognized activity in this human turn; never implies the next action. */
  lastKnownPhase?: Exclude<TaskPhase, "unknown">;
  /** Native System One evidence. Absent for legacy deciders and their cache keys. */
  activity?: TaskActivitySignal;
  /** Bounded categorical activity batches, newest first; never command text. */
  recentActivities?: ActivityObservation["kind"][][];
  recentShellFamilies?: ShellActivityFamily[];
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

/** Historical shell splitter for legacy decision modes. */
function splitLegacyShellList(command: string): string[] | null {
  if (command.length > 4096 || /[\x00\x60<>]/.test(command) || command.includes("$(")) {
    return null;
  }
  const segments: string[] = [];
  let quote = "";
  let start = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      if (i + 1 >= command.length || /[\r\n]/.test(command[i + 1])) return null;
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
    if (ch === "#" || ch === "(" || ch === ")" || ch === "{" || ch === "}") return null;
    if (ch === "&" && command[i + 1] !== "&") return null;
    if (ch === "|" && command[i + 1] === "|") return null;
    if (ch === ";" || ch === "\n" || ch === "\r" || ch === "|" || ch === "&") {
      const segment = command.slice(start, i).trim();
      if (!segment || segments.length >= 15) return null;
      segments.push(segment);
      if (ch === "&") i++;
      start = i + 1;
    }
  }
  if (quote) return null;
  const tail = command.slice(start).trim();
  if (!tail) return null;
  segments.push(tail);
  return segments;
}

/** Classify only bounded, recognized operation lists; never execute them. */
function classifyShellActivities(command: string, native = false): TaskPhase[] {
  const segments = native ? splitNativeShellList(command) : splitLegacyShellList(command);
  if (!segments) return ["unknown"];

  const phases: TaskPhase[] = [];
  for (const rawSegment of segments) {
    // Normalize only common literal Git options, not arbitrary -c/config or
    // shell prefixes. The command lexer has already rejected substitutions.
    const segment = native
      ? rawSegment.replace(/^git\s+(?:(?:--no-pager|-C\s+(?:'[^']*'|"[^"]*"|[^\s'"]+))\s+)+/, "git ")
      : rawSegment;
    // A working-directory change is setup, not evidence of implementation.
    if (/^cd\s+/.test(segment) && segments.length > 1 && phases.length === 0) continue;
    if (native && /^(?:bunx|npx(?:\s+(?:--yes|-y|--no-install))?|pnpm exec|yarn exec|npm exec(?: --)?)\s+(?:vitest|jest|tsc|eslint|playwright test)\b/.test(segment)) {
      phases.push("testing");
    } else if (native && /^(?:node\s+--test(?:\s|$)|bun\s+test(?:\s|$))/.test(segment)) {
      phases.push("testing");
    } else if (native && /^(?:npm|pnpm|bun|yarn)\s+(?:run\s+)?build(?::[a-zA-Z0-9_-]+)*(?:\s|$)/.test(segment)) {
      phases.push("testing");
    } else if (native && /^(?:docker|podman)\s+(?:ps|logs|inspect|version|info)(?:\s|$)/.test(segment)) {
      phases.push("research");
    } else if (native && /^(?:docker|podman)\s+compose\s+(?:ps|logs|config)(?:\s|$)/.test(segment)) {
      phases.push("research");
    } else if (native && /^(?:which|file|du|df)(?:\s|$)/.test(segment)) {
      phases.push("research");
    } else if (native && /^gh\s+pr\s+(?:view|diff|checks)(?:\s|$)/.test(segment)) {
      phases.push("review");
    } else if (native && /^gh\s+(?:issue\s+(?:view|list)|pr\s+list|run\s+(?:view|list))(?:\s|$)/.test(segment)) {
      phases.push("research");
    } else if (/^(?:npm|pnpm|bun|yarn)\s+(?:run\s+)?(?:test|typecheck|lint)(?::[a-zA-Z0-9_-]+)*(?:\s|$)|^(?:pytest|vitest|tsc|cargo test|go test)\b/.test(segment)) {
      phases.push("testing");
    } else if (native && /^(?:git\s+(?:branch\s+--show-current|remote\s+-v|ls-tree|rev-list|describe|cat-file)(?:\s|$)|jq(?:\s|$)|stat(?:\s|$)|realpath(?:\s|$)|readlink(?:\s|$))/.test(segment)) {
      phases.push("research");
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
  return phases.length ? phases : ["unknown"];
}

function classifyShellActivity(command: string): TaskPhase {
  const phases = classifyShellActivities(command);
  return phases.every((phase) => phase === phases[0]) ? phases[0] : "unknown";
}

function toolOperation(raw: unknown): string {
  const call = record(raw);
  const fn = record(call.function);
  const rawName = fn.name ?? call.name;
  if (typeof rawName !== "string" || rawName.length > 512) return "";
  const name = rawName.toLowerCase().split(".").pop() ?? "";
  // MCP namespace is only used locally, never forwarded.
  return name.startsWith("mcp__") ? (name.split("__").pop() ?? "") : name;
}

function toolCommand(raw: unknown, native = false): string | undefined {
  const call = record(raw);
  const fn = record(call.function);
  let args = call.input ?? call.arguments ?? fn.arguments;
  if (typeof args === "string") {
    // JSON escaping and metadata must not consume the native command's own 4 KiB bound.
    if (args.length > (native ? 16384 : 4096)) return undefined;
    try {
      args = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  const command = record(args).command ?? record(args).cmd;
  return typeof command === "string" ? command : native && Array.isArray(command) ? nativeArgvCommand(command) : undefined;
}

function toolPhase(raw: unknown, operation = toolOperation(raw)): TaskPhase {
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
    const command = toolCommand(raw);
    return command === undefined ? "unknown" : classifyShellActivity(command);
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
  return calls.map((call) => toolPhase(call));
}

const MAX_ACTIVITY_ITEMS = 256;
const MAX_ACTIVITY_BATCHES = 8;
const MAX_TOOL_CALLS = 32;
const MAX_CONTENT_PARTS = 64;
const MAX_NATIVE_COMMANDS = 8;

function nativeGoalPhase(text: string): TaskPhase {
  const value = text.slice(0, 8000).trim();
  // A direct action outranks nouns describing its object ("implement the
  // architecture"). Negation and multi-stage prose remain conservative hints.
  if (/^(?:do not|don't|never|no|nunca)\b/i.test(value)) return "unknown";
  if (/^(?:implement(?:a|ar)?|refactor(?:iza|izar)?|migra(?:r|te)?|corrige|fix|develop|desarrolla|crea)\b/i.test(value))
    return "implementation";
  if (/^(?:audit(?:a|ar)?|review|revisa(?:r)?)\b/i.test(value)) return "review";
  if (/^(?:debug|diagnose|diagnostica(?:r)?)\b/i.test(value)) return "debugging";
  if (/^(?:investig(?:a|ar|ate)|explor(?:a|ar|e)|research)\b/i.test(value)) return "research";
  if (/^(?:test|verifica(?:r)?|valida(?:r)?|validate)\b/i.test(value)) return "testing";
  return classifyTaskPhase(value);
}

function unknownObservation(reason: NonNullable<ActivityObservation["reason"]>): ActivityObservation {
  return { kind: "unknown", reason };
}

function shellFamily(command: string): ShellActivityFamily {
  // Match only literal leading executables. Never forward the matched text.
  // A script runtime says nothing about the script's purpose.
  const first = /^(?:(?:\/usr)?\/bin\/)?([a-zA-Z0-9_.-]+)(?:\s|$)/.exec(command.trim())?.[1];
  if (first === "git" || first === "gh") return "version_control";
  if (first && /^(npm|pnpm|bun|bunx|npx|yarn|pip|pip3)$/.test(first)) return "package_manager";
  if (first && /^(python|python3|node|deno|ruby|perl|bash|sh|zsh)$/.test(first)) return "script_runtime";
  if (first && /^(docker|podman|kubectl|helm)$/.test(first)) return "container";
  if (first && /^(pytest|vitest|jest|tsc|eslint|playwright)$/.test(first)) return "test_runner";
  if (first && /^(rg|grep|find|cat|sed|awk|head|tail|ls|jq|stat)$/.test(first)) return "file_inspection";
  return "opaque";
}

function observeShell(command: string | undefined): ActivityObservation[] {
  if (command === undefined) return [unknownObservation("unsupported_shell_command")];
  const family = shellFamily(command.slice(0, 4096));
  return classifyShellActivities(command, true).map((kind) => ({
    ...(kind === "unknown" ? unknownObservation("unsupported_shell_command") : { kind }),
    shellFamily: family,
  }));
}

function observeTool(raw: unknown): ActivityObservation[] {
  const operation = toolOperation(raw).replace(/-/g, "_");
  if (/^(bash|shell|shell_command|exec_command|run_shell|run_shell_command|terminal|run_command)$/.test(operation))
    return observeShell(toolCommand(raw, true));
  // Task bookkeeping is not evidence that the agent is planning its work.
  if (/^(todowrite|todo_write|taskcreate|taskupdate|tasklist|taskget|task_create|task_update|task_list|task_get|update_plan|updateplan)$/.test(operation))
    return [{ kind: "administrative" }];
  if (/^(readfile|readmultiplefiles|listdirectory|listfiles|searchfiles|get_file_contents|search_code|fetch_file)$/.test(operation))
    return [{ kind: "research" }];
  if (/^(applypatch|writefile|editfile|multiedit|replace_file)$/.test(operation))
    return [{ kind: "implementation" }];
  if (/^(runtests|runtest|run_test_suite)$/.test(operation)) return [{ kind: "testing" }];
  const phase = toolPhase(raw, operation);
  return [phase === "unknown" ? unknownObservation("unsupported_tool") : { kind: phase }];
}

function observeNativeShell(item: RecordValue): ActivityObservation[] {
  const action = record(item.action);
  if (Array.isArray(action.commands)) {
    const commands = action.commands;
    if (!commands.length || commands.length > MAX_NATIVE_COMMANDS ||
        !commands.every((command) => typeof command === "string" && command.length <= 4096))
      return [unknownObservation("unsupported_shell_command")];
    return commands.flatMap((command) => observeShell(command as string));
  }
  const argv = action.command;
  if (typeof argv === "string") return observeShell(argv);
  if (!Array.isArray(argv) || !argv.length || argv.length > 64 ||
      !argv.every((part) => typeof part === "string" && part.length <= 4096))
    return [unknownObservation("unsupported_payload")];
  return observeShell(nativeArgvCommand(argv));
}

function observeMessage(value: unknown): ActivityObservation[] {
  const item = record(value);
  switch (item.type) {
    case "function_call":
    case "custom_tool_call":
    case "mcp_call":
      return observeTool(item);
    case "apply_patch_call":
      return [{ kind: "implementation" }];
    case "shell_call":
    case "local_shell_call":
      return observeNativeShell(item);
    case "web_search_call":
    case "file_search_call":
      return [{ kind: "research" }];
    case "computer_call":
    case "code_interpreter_call":
      return [unknownObservation("unsupported_payload")];
  }
  if (typeof item.type === "string" && item.type.length <= 64 && item.type.endsWith("_call"))
    return [unknownObservation("unsupported_payload")];
  if (item.role !== "assistant") return [];
  const calls: unknown[] = [];
  let truncated = false;
  if (Array.isArray(item.tool_calls)) {
    truncated ||= item.tool_calls.length > MAX_TOOL_CALLS;
    calls.push(...item.tool_calls.slice(-MAX_TOOL_CALLS));
  }
  if (Array.isArray(item.content)) {
    truncated ||= item.content.length > MAX_CONTENT_PARTS;
    calls.push(...item.content.slice(-MAX_CONTENT_PARTS).filter((part) => {
      const type = record(part).type;
      return type === "tool_use" || type === "server_tool_use";
    }));
  }
  if (item.function_call) calls.push(item.function_call);
  truncated ||= calls.length > MAX_TOOL_CALLS;
  const observations = calls.slice(-MAX_TOOL_CALLS).flatMap(observeTool);
  if (truncated) observations.push(unknownObservation("batch_truncated"));
  return observations;
}

function analyzeNativeTaskPhase(
  body: unknown,
  turn: NonNullable<ReturnType<typeof extractDecisionUserTurn>>
): TaskPhaseSignal {
  const goal = nativeGoalPhase(turn.state);
  const items = record(body)[turn.source];
  const batches: ActivityBatch[] = [];
  let historyTruncated = false;
  if (turn.continuation && Array.isArray(items)) {
    const start = Math.max(turn.index + 1, items.length - MAX_ACTIVITY_ITEMS);
    historyTruncated = start > turn.index + 1;
    for (let index = items.length - 1; index >= start; index--) {
      const observations = observeMessage(items[index]);
      if (!observations.length) continue;
      batches.push({ index, observations });
      if (batches.length >= MAX_ACTIVITY_BATCHES) {
        historyTruncated ||= index > start;
        break;
      }
    }
  }
  const activity = resolveTaskActivity(goal, batches, turn.continuation, historyTruncated);
  return {
    phase: activity.activePhase,
    boundary: batches[0]?.index ?? turn.index,
    ...(activity.previousActivity && { lastKnownPhase: activity.previousActivity }),
    activity,
    recentActivities: batches.slice(0, 4).map((batch) => [...new Set(batch.observations.map((item) => item.kind))]),
    recentShellFamilies: [...new Set(batches.slice(0, 4).flatMap((batch) => batch.observations.flatMap((item) => item.shellFamily ? [item.shellFamily] : [])))],
  };
}

export function analyzeTaskPhase(
  body: unknown,
  turn?: ReturnType<typeof extractDecisionUserTurn>,
  latestActivity = false
): TaskPhaseSignal {
  if (latestActivity) {
    // Native phase analysis is advisory only. A classification or extraction
    // fault here must not bypass Jev or invalidate an accepted model.
    try {
      const nativeTurn = turn === undefined ? extractDecisionUserTurn(body) : turn;
      return nativeTurn
        ? analyzeNativeTaskPhase(body, nativeTurn)
        : { phase: "unknown", boundary: -1 };
    } catch {
      return { phase: "unknown", boundary: -1, activity: unavailableTaskActivity() };
    }
  }
  turn = turn === undefined ? extractDecisionUserTurn(body) : turn;
  if (!turn) return { phase: "unknown", boundary: -1 };
  let phase = classifyTaskPhase(turn.state);
  let boundary = turn.index;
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
    if (next === "research" && (phase === "architecture" || phase === "planning")) continue;
    if (next !== phase) {
      phase = next;
      boundary = i;
    }
  }
  return { phase, boundary };
}
