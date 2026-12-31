/**
 * What a decider is shown: the menu of model ids, one description per entry, and the
 * bounded text of the latest human instruction. Native Choice may separately add
 * bounded recent agent evidence; this module never reads raw tool output or system prompts.
 *
 * Menu and descriptions ported from #18555 (decisionModelStrategy.ts).
 */
import type { ProviderCandidate } from "../autoCombo/scoring.ts";
import { stripHarnessWrappers } from "../specificityRules.ts";
import { MAX_DECISION_MENU_ITEMS } from "./types.ts";
import { describeNativeCatalogRates } from "./nativePricingEvidence.ts";
import { selectNativeMenu } from "./candidateMenu.ts";
import type { DecisionRoutingConfig } from "./schema.ts";

/** Menu cap shared by every decider (and by the `descriptions` schema). */
export { MAX_DECISION_MENU_ITEMS } from "./types.ts";
/** Cap on the user text sent to a decider. */
export const MAX_DECISION_STATE_CHARS = 8_000;

type Part = { type?: unknown; text?: unknown } | null;

/** Joined text parts (`text` / `input_text`) of one message content; `null` when empty. */
function readContentText(content: unknown): string | null {
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const text = content
    .map((part: unknown) => {
      const item = part as Part;
      const isText = item?.type === "text" || item?.type === "input_text";
      return isText && typeof item?.text === "string" ? item.text : "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
  return text || null;
}

export interface DecisionUserTurn {
  state: string;
  /** Only needed when the transmitted state was truncated; never sent to the decider. */
  fullStateDigest?: string;
  /** The original goal exceeded the transport ceiling, even without a cache fingerprint. */
  stateTruncated?: true;
  /** Stable, bounded wire message identity where supplied. Never sent to the decider. */
  messageId?: string;
  source: "messages" | "input";
  index: number;
  continuation: boolean;
}

type StateFingerprint = (text: string) => string;

function boundedState(
  text: string,
  fingerprint?: StateFingerprint
): Pick<DecisionUserTurn, "state" | "fullStateDigest" | "stateTruncated"> {
  return {
    state: text.slice(0, MAX_DECISION_STATE_CHARS),
    ...(text.length > MAX_DECISION_STATE_CHARS && { stateTruncated: true as const }),
    ...(fingerprint && text.length > MAX_DECISION_STATE_CHARS && {
      fullStateDigest: fingerprint(text),
    }),
  };
}

/** Anthropic encodes tool results as user-role messages. Never inspect their payloads. */
function isToolResultOnly(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  let hasToolResult = false;
  for (const part of content) {
    const item = part as Part;
    if (item?.type === "tool_result") {
      hasToolResult = true;
      continue;
    }
    if (
      (item?.type === "text" || item?.type === "input_text") &&
      typeof item.text === "string" &&
      !stripHarnessWrappers(item.text).trim()
    ) {
      continue;
    }
    return false;
  }
  return hasToolResult;
}

const RESPONSE_TOOL_OUTPUT_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "computer_call_output",
  "local_shell_call_output",
  "shell_call_output",
  "apply_patch_call_output",
]);

function lastUserTurn(
  items: unknown,
  source: DecisionUserTurn["source"],
  fingerprint?: StateFingerprint
): DecisionUserTurn | null {
  if (!Array.isArray(items)) return null;
  let continuation = false;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index] as {
      role?: unknown;
      type?: unknown;
      content?: unknown;
      id?: unknown;
    } | null;
    if (!item) continue;
    if (
      item.role === "tool" ||
      item.role === "function" ||
      (source === "input" &&
        typeof item.type === "string" &&
        RESPONSE_TOOL_OUTPUT_TYPES.has(item.type))
    ) {
      continuation = true;
      continue;
    }
    if (item.role !== "user") continue;
    if (item.type !== undefined && item.type !== "message") continue;
    if (isToolResultOnly(item.content)) {
      continuation = true;
      continue;
    }
    // A genuine new user message with no text (e.g. an image) is a boundary:
    // do not silently route it according to an older, unrelated task.
    const rawText = readContentText(item.content);
    const text = rawText ? stripHarnessWrappers(rawText).trim() : null;
    // Harness-generated reminders/command output are not a fresh human task.
    if (rawText && !text) {
      continuation = true;
      continue;
    }
    return text
      ? {
          ...boundedState(text, fingerprint),
          source,
          index,
          continuation,
          ...(typeof item.id === "string" && item.id.length > 0 && item.id.length <= 256
            ? { messageId: item.id }
            : {}),
        }
      : null;
  }
  return null;
}

/**
 * Bounded latest human instruction, skipping explicit tool-result continuations.
 * Only top-level user text is read; never system/assistant messages or tool payloads.
 * With no human text in the available history, keep the normal no_user_text fallback.
 */
export function extractDecisionUserTurn(
  body: unknown,
  fingerprint?: StateFingerprint
): DecisionUserTurn | null {
  if (!body || typeof body !== "object") return null;
  const record = body as { messages?: unknown; input?: unknown };
  // A messages envelope is authoritative, including a genuine textless
  // human boundary; do not accidentally resurrect an older input task.
  if (Array.isArray(record.messages) && record.messages.length > 0) {
    return lastUserTurn(record.messages, "messages", fingerprint);
  }
  if (typeof record.input === "string") {
    const text = stripHarnessWrappers(record.input).trim();
    return text
      ? {
          ...boundedState(text, fingerprint),
          source: "input",
          index: 0,
          continuation: false,
        }
      : null;
  }
  return lastUserTurn(record.input, "input", fingerprint);
}

/** A textless, explicit image turn can still be routed from its modality.
 * Never read the image, its URL, or tool-output content. Do not resurrect a past goal. */
export function extractImageOnlyDecisionTurn(body: unknown): DecisionUserTurn | null {
  if (!body || typeof body !== "object") return null;
  const request = body as { messages?: unknown; input?: unknown };
  const source = Array.isArray(request.messages) && request.messages.length ? "messages" : "input";
  const items = request[source];
  if (!Array.isArray(items)) return null;
  const index = items.length - 1;
  const item = items[index] as { role?: unknown; type?: unknown; content?: unknown } | undefined;
  if (
    item?.role !== "user" ||
    (item.type !== undefined && item.type !== "message") ||
    !Array.isArray(item.content) ||
    readContentText(item.content)
  ) return null;
  const hasImage = item.content.some((part: unknown) => {
    const type = (part as Part)?.type;
    return type === "image" || type === "image_url" || type === "input_image";
  });
  if (!hasImage || item.content.some((part: unknown) => (part as Part)?.type === "tool_result"))
    return null;
  return {
    state: "The current user request contains an image and no text. Select a suitable model for visual understanding.",
    source,
    index,
    continuation: false,
  };
}

export function extractDecisionUserText(body: unknown): string | null {
  return extractDecisionUserTurn(body)?.state ?? null;
}

/** Unique pool models in pool order, capped at `MAX_DECISION_MENU_ITEMS`. */
export function buildDecisionMenu(
  candidates: (Pick<ProviderCandidate, "model"> & Partial<Pick<ProviderCandidate, "provider" | "costPer1MTokens" | "pricingSource">>)[],
  maxCandidates = MAX_DECISION_MENU_ITEMS,
  config?: Pick<DecisionRoutingConfig, "decider" | "economyModel" | "strategicModel" | "modelRoles">
): string[] {
  const limit = Number.isInteger(maxCandidates)
    ? Math.min(MAX_DECISION_MENU_ITEMS, Math.max(2, maxCandidates))
    : MAX_DECISION_MENU_ITEMS;
  return config?.decider === "systemone"
    ? selectNativeMenu(candidates, limit, config)
    : [...new Set(candidates.map((item) => item.model))].slice(0, limit);
}

/**
 * One description per menu entry. An operator description (by model id, else by
 * `provider/model`) wins; otherwise the text carries the pool's cost ranking, but only
 * when costs differ — unpriced models are left out of the ranking.
 */
export function describeDecisionMenu(
  menu: string[],
  candidates: Pick<
    ProviderCandidate,
    "provider" | "model" | "costPer1MTokens" | "pricingSource" | "catalogPricing"
  >[],
  descriptions: Record<string, string> | undefined,
  includeModelCosts = false,
  nativeCatalogRates = false
): Record<string, string> {
  const nativeRates = includeModelCosts && nativeCatalogRates;
  const costs = new Map<string, number>();
  const groups = new Map<string, typeof candidates>();
  const selected = new Set(menu);
  for (const item of candidates) {
    if (!selected.has(item.model)) continue;
    let group = groups.get(item.model);
    if (!group) groups.set(item.model, (group = []));
    group.push(item);
    if (nativeRates) continue; // Native evidence uses unblended input/output rates, not cost ranks.
    const cost = item.costPer1MTokens;
    if (item.pricingSource === "unknown") continue;
    if (!Number.isFinite(cost) || cost < 0) continue;
    costs.set(item.model, Math.min(costs.get(item.model) ?? Infinity, cost));
  }
  const ranked = nativeRates ? [] : [...new Set(menu.map((id) => costs.get(id)).filter((c) => c !== undefined))].sort(
    (a, b) => a - b
  );
  const costRanks = new Map(ranked.map((cost, index) => [cost, index + 1]));
  return Object.fromEntries(
    menu.map((id) => {
      const group = groups.get(id) ?? [];
      let operator = descriptions && Object.hasOwn(descriptions, id) ? descriptions[id] : undefined;
      if (operator === undefined && descriptions) {
        for (const item of group) {
          const key = `${item.provider}/${id}`;
          if (Object.hasOwn(descriptions, key) && descriptions[key]) {
            operator = descriptions[key];
            break;
          }
        }
      }
      if (nativeRates) {
        const rates = describeNativeCatalogRates(group);
        // Distinguish route metadata without changing the accepted semantic key.
        // Never include account identity or make a provider-specific price promise.
        const routes = new Map<string, typeof candidates>();
        for (const item of group) {
          let route = routes.get(item.provider);
          if (!route) routes.set(item.provider, (route = []));
          route.push(item);
        }
        const routeEvidence = routes.size > 1
          ? "; eligible provider routes: " + [...routes].slice(0, 8).map(([provider, items]) => {
              const key = `${provider}/${id}`;
              const routeDescription = descriptions && Object.hasOwn(descriptions, key)
                ? descriptions[key] : undefined;
              return `${JSON.stringify(provider)}: ${describeNativeCatalogRates(items)}${routeDescription ? `; ${routeDescription}` : ""}`;
            }).join(" | ") + (routes.size > 8 ? `; ${routes.size - 8} additional routes` : "")
          : "";
        return [id, `${operator || `Model ${id}`}; ${rates}${routeEvidence}`];
      }
      if (operator && !includeModelCosts) return [id, operator];
      const cost = costs.get(id);
      const description = operator || `Model ${id}`;
      if (cost === undefined) {
        return [id, includeModelCosts ? `${description}; catalog price unknown` : description];
      }
      if (ranked.length < 2) {
        return [
          id,
          includeModelCosts
            ? `${description}; estimated cost $${Number(cost.toPrecision(3))} per 1M tokens`
            : description,
        ];
      }
      return [
        id,
        `${description}; estimated cost $${Number(cost.toPrecision(3))} per 1M tokens (cost rank ${
          costRanks.get(cost)
        } of ${ranked.length}, 1 = cheapest)`,
      ];
    })
  );
}
