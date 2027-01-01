import { extractDecisionUserText, MAX_DECISION_STATE_CHARS } from "./menu.ts";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Structural continuation evidence only; never forwards tool names, arguments, results,
 * assistant text, hidden reasoning, system messages or credentials. */
export function buildJevAgentState(body: unknown): string | null {
  const request = record(body);
  let goal = extractDecisionUserText(body);
  if (!request) return goal;
  const items = Array.isArray(request.messages)
    ? request.messages
    : Array.isArray(request.input) ? request.input : [];
  // Claude can end on a user-role tool_result envelope. Recover only earlier user text.
  if (!goal) {
    for (let index = items.length - 1; index >= Math.max(0, items.length - 16); index--) {
      goal = extractDecisionUserText({ messages: [items[index]] });
      if (goal) break;
    }
  }
  let calls = 0;
  let results = 0;
  let assistantTurns = 0;
  for (const value of items.slice(-16)) {
    const item = record(value);
    if (!item) continue;
    if (item.role === "user" && typeof item.content === "string" && item.content.trim()) {
      calls = 0;
      results = 0;
      assistantTurns = 0;
    }
    if (item.role === "assistant") {
      assistantTurns++;
      if (Array.isArray(item.tool_calls)) calls += Math.min(16, item.tool_calls.length);
    }
    if (item.role === "tool" || item.type === "function_call_output") results++;
    if (item.type === "function_call") calls++;
    if (Array.isArray(item.content)) {
      for (const value of item.content.slice(0, 16)) {
        const part = record(value);
        if (item.role === "assistant" && part?.type === "tool_use") calls++;
        if (item.role === "user" && part?.type === "tool_result") results++;
      }
    }
  }
  if (!calls && !results) return goal;
  const activity = `Recent agent activity (observations only): assistant turns=${assistantTurns}; tool calls=${Math.min(calls, 32)}; tool results=${Math.min(results, 32)}. Exact next action unknown.`;
  return goal
    ? `${goal.slice(0, MAX_DECISION_STATE_CHARS - activity.length - 2)}\n\n${activity}`
    : activity;
}
