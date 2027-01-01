/**
 * What a decider is shown: the menu of model ids, one description per entry, and the
 * bounded text of the last user message. Nothing else of the request leaves the process:
 * no system prompt, tools, assistant turns, tool output, headers or account data.
 *
 * Menu and descriptions ported from #18555 (decisionModelStrategy.ts).
 */
import type { ProviderCandidate } from "../autoCombo/scoring.ts";
import { DECISION_ROLE_LABELS, type DecisionModelRole } from "./modelRoles.ts";

/** Menu cap shared by every decider (and by the `descriptions` schema). */
export const MAX_DECISION_MENU_ITEMS = 50;
/** Cap on the user text sent to a decider. */
export const MAX_DECISION_STATE_CHARS = 8_000;

type Part = { type?: unknown; text?: unknown } | null;

/** Joined text parts (`text` / `input_text`) of one message content; `null` when empty. */
function readContentText(content: unknown): string | null {
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  // Keep only the bounded prefix; do not concatenate arbitrarily large tool-client payloads.
  let prefix = "";
  let length = 0;
  let lastTextEnd = 0;
  for (const part of content as Part[]) {
    if ((part?.type !== "text" && part?.type !== "input_text") ||
      typeof part.text !== "string" || !part.text) continue;
    const chunk = length ? part.text : part.text.trimStart();
    if (!chunk) continue;
    if (length) {
      if (prefix.length < MAX_DECISION_STATE_CHARS) prefix += "\n";
      length++;
    }
    const remaining = MAX_DECISION_STATE_CHARS - prefix.length;
    if (remaining > 0) prefix += chunk.slice(0, remaining);
    const trimmedLength = chunk.trimEnd().length;
    if (trimmedLength) lastTextEnd = length + trimmedLength;
    length += chunk.length;
    if (lastTextEnd >= MAX_DECISION_STATE_CHARS) return prefix;
  }
  return prefix.slice(0, lastTextEnd) || null;
}

/** Text of the last `role: "user"` item of a messages / Responses input array. */
function lastUserText(items: unknown): string | null {
  if (!Array.isArray(items)) return null;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index] as { role?: unknown; type?: unknown; content?: unknown } | null;
    if (!item || item.role !== "user") continue;
    if (item.type !== undefined && item.type !== "message") continue;
    return readContentText(item.content);
  }
  return null;
}

/**
 * Bounded text of the last user message: chat/Claude `messages`, else Responses `input`
 * (a string or message items). Claude's top-level `system` and Responses `instructions`
 * are never read. `null` when the request carries no user text.
 */
export function extractDecisionUserText(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const record = body as { messages?: unknown; input?: unknown };
  const text =
    lastUserText(record.messages) ??
    (typeof record.input === "string" ? record.input.trim() || null : lastUserText(record.input));
  return text ? text.slice(0, MAX_DECISION_STATE_CHARS) : null;
}

/** Unique pool models in pool order, capped at `MAX_DECISION_MENU_ITEMS`. */
export function buildDecisionMenu(candidates: Pick<ProviderCandidate, "model">[]): string[] {
  const models = new Set<string>();
  for (const candidate of candidates) {
    models.add(candidate.model);
    if (models.size === MAX_DECISION_MENU_ITEMS) break;
  }
  return [...models];
}

/**
 * One description per menu entry. An operator description (by model id, else by
 * `provider/model`) wins; otherwise the text carries the pool's cost ranking, but only
 * when costs differ — unpriced models are left out of the ranking.
 */
export function describeDecisionMenu(
  menu: string[],
  candidates: (Pick<ProviderCandidate, "provider" | "model" | "costPer1MTokens"> &
    Partial<Pick<ProviderCandidate, "priceKnown" | "quotaObserved" | "quotaRemaining" | "p95LatencyMs" | "latencyAssumed">>)[],
  descriptions: Record<string, string> | undefined,
  modelRoles?: Record<string, DecisionModelRole>
): Record<string, string> {
  const native = modelRoles !== undefined;
  type Summary = { cost?: number; operator?: string; quota?: number; latency?: number; operational: boolean };
  const summaries = new Map<string, Summary>();
  for (const id of menu) summaries.set(id, { operational: false });
  for (const item of candidates) {
    const summary = summaries.get(item.model);
    if (!summary) continue;
    if (descriptions && !summary.operator) {
      const key = `${item.provider}/${item.model}`;
      if (Object.hasOwn(descriptions, key) && descriptions[key]) summary.operator = descriptions[key];
    }
    const cost = item.costPer1MTokens;
    if ((!native || item.priceKnown !== false) && Number.isFinite(cost) && cost >= 0) {
      summary.cost = Math.min(summary.cost ?? Infinity, cost);
    }
    if (!native) continue;
    summary.operational ||= item.priceKnown !== undefined || item.quotaObserved !== undefined;
    const quota = item.quotaRemaining;
    if (item.quotaObserved && typeof quota === "number" && Number.isFinite(quota)) {
      summary.quota = Math.max(summary.quota ?? -Infinity, quota);
    }
    const latency = item.p95LatencyMs;
    if (item.latencyAssumed === false && typeof latency === "number" && Number.isFinite(latency) && latency > 0) {
      summary.latency = Math.min(summary.latency ?? Infinity, latency);
    }
  }
  const ranked = native ? [] : [...new Set(menu.map((id) => summaries.get(id)?.cost)
    .filter((cost): cost is number => cost !== undefined))].sort((a, b) => a - b);
  return Object.fromEntries(menu.map((id) => {
    const summary = summaries.get(id)!;
    const operator = (descriptions && Object.hasOwn(descriptions, id) ? descriptions[id] : undefined) ?? summary.operator;
    const cost = summary.cost;
    if (native) {
      const role = modelRoles && Object.hasOwn(modelRoles, id) ? modelRoles[id] : undefined;
      const price = cost === undefined ? "estimated cost unknown" : `estimated cost $${Number(cost.toPrecision(3))} per 1M tokens`;
      const evidence = summary.operational ? `; observed quota: ${summary.quota !== undefined ? `${summary.quota}% best known account` : "unknown"}; measured latency: ${summary.latency !== undefined ? `${Math.round(summary.latency)} ms best known route` : "unknown"}` : "";
      return [id, `${operator || `Model ${id}`}; role: ${DECISION_ROLE_LABELS[role ?? "standard"]}; ${price}${evidence}`];
    }
    if (operator) return [id, operator];
    if (cost === undefined || ranked.length < 2) return [id, `Model ${id}`];
    return [id, `Model ${id}; estimated cost $${Number(cost.toPrecision(3))} per 1M tokens (cost rank ${ranked.indexOf(cost) + 1} of ${ranked.length}, 1 = cheapest)`];
  }));
}
