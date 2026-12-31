/** Native Choice context evidence: bounded, optional and never an eligibility gate. */
import { MAX_DECISION_MENU_ITEMS } from "./types.ts";

export interface NativeContextRequest {
  comboContextLength?: unknown;
  requestedOutputTokens?: number;
}

export interface ContextLimits {
  window: number | null;
  input: number | null;
}

type CandidateIdentity = { provider: string; model: string };
export type ContextLimitLookup = (
  candidate: CandidateIdentity,
  request: NativeContextRequest
) => Promise<ContextLimits | null>;

export type ContextFit = "fits_estimate" | "may_require_compaction" | "unknown";

export function positiveContextLimit(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function contextFit(
  limits: ContextLimits | undefined,
  estimatedInputTokens: number | undefined,
  requestedOutputTokens = 0
): ContextFit {
  const input = positiveContextLimit(estimatedInputTokens);
  if (input === null || !limits) return "unknown";
  const window = positiveContextLimit(limits.window);
  const inputCap = positiveContextLimit(limits.input);
  const output = positiveContextLimit(requestedOutputTokens) ?? 0;
  if ((inputCap !== null && input > inputCap) || (window !== null && input + output > window))
    return "may_require_compaction";
  // An input-only bound cannot establish total-window fit.
  return window !== null ? "fits_estimate" : "unknown";
}

/**
 * Resolve the actual catalog model via the same host resolver used by dispatch.
 * In particular, a reasoning-effort selector is not necessarily a separate
 * upstream model. Never promote an alias override into a larger execution cap.
 * These are declared bounds, not a claim about translated/calibrated input.
 */
export const resolveRuntimeContextLimits: ContextLimitLookup = async (candidate, request) => {
  const [{ getModelInfo }, { resolveModelAlias }, capabilities] = await Promise.all([
    import("../../../src/sse/services/model.ts"),
    import("../modelDeprecation.ts"),
    import("../../../src/lib/modelCapabilities"),
  ]);
  const info = await getModelInfo(`${candidate.provider}/${candidate.model}`);
  if (info?.provider !== candidate.provider || typeof info?.model !== "string") return null;
  const model = resolveModelAlias(info.model, info.provider);
  const identity = { provider: info.provider, model };
  const declaredWindow = positiveContextLimit(capabilities.getModelContextLimit(identity));
  const explicitWindow = positiveContextLimit(request.comboContextLength);
  const window = explicitWindow === null
    ? declaredWindow
    : declaredWindow === null
      ? explicitWindow
      : Math.min(explicitWindow, declaredWindow);
  const input = positiveContextLimit(capabilities.resolveInputTokenCapForGate(identity, { isCombo: true }));
  return { window, input };
};

/**
 * One lookup per distinct provider/model route, never per account. Only
 * publish bounds known across every eligible route; use their minimum, not
 * the most optimistic provider. The optional lookup count and deadline are
 * bounded independently of the number of credentials.
 */
export async function collectNativeContextLimits(
  menu: readonly string[],
  candidates: readonly CandidateIdentity[],
  request: NativeContextRequest,
  options: { lookup?: ContextLimitLookup; signal?: AbortSignal | null; timeoutMs?: number } = {}
): Promise<ReadonlyMap<string, ContextLimits>> {
  const resolved = new Map<string, ContextLimits>();
  const { signal } = options;
  if (signal?.aborted) return resolved;
  const selected = new Set(menu.slice(0, MAX_DECISION_MENU_ITEMS));
  const providers = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    if (!selected.has(candidate.model)) continue;
    let group = providers.get(candidate.model);
    if (!group) providers.set(candidate.model, (group = new Set()));
    group.add(candidate.provider);
  }
  const lookup = options.lookup ?? resolveRuntimeContextLimits;
  const pending: CandidateIdentity[] = [];
  // Preserve single-provider evidence first, then complete multi-route
  // groups when there is room. Never advertise a partial group's bounds.
  const maxLookups = MAX_DECISION_MENU_ITEMS * 2;
  const groups = [...providers];
  for (const [model, group] of [
    ...groups.filter(([, routes]) => routes.size === 1),
    ...groups.filter(([, routes]) => routes.size > 1),
  ]) {
    if (pending.length + group.size > maxLookups) continue;
    for (const provider of group) pending.push({ provider, model });
  }
  if (!pending.length) return resolved;
  const routeLimits = new Map<string, Map<string, ContextLimits>>();
  const timeoutMs = Math.min(100, Math.max(1, positiveContextLimit(options.timeoutMs) ?? 100));
  const expiresAt = performance.now() + timeoutMs;
  let closed = false;
  const stopped = () => closed || signal?.aborted || performance.now() >= expiresAt;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach: (() => void) | undefined;
  const stop = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    if (signal) {
      const abort = () => resolve();
      signal.addEventListener("abort", abort, { once: true });
      detach = () => signal.removeEventListener("abort", abort);
      if (signal.aborted) resolve();
    }
  });
  try {
    await Promise.race([
      stop,
      Promise.all(pending.map(async ({ model, provider }) => {
        try {
          if (stopped()) return;
          const limits = await lookup({ provider, model }, request);
          if (stopped() || !limits) return;
          const window = positiveContextLimit(limits.window);
          const input = positiveContextLimit(limits.input);
          let known = routeLimits.get(model);
          if (!known) routeLimits.set(model, (known = new Map()));
          known.set(provider, { window, input });
        } catch {
          // Missing catalog evidence is neutral and never invokes Rules.
        }
      })),
    ]);
  } finally {
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    detach?.();
  }
  if (signal?.aborted) return resolved;
  for (const [model, group] of providers) {
    const known = routeLimits.get(model);
    if (!known || known.size !== group.size) continue;
    const limits = [...known.values()];
    const conservative = (key: keyof ContextLimits): number | null => {
      const values = limits.map((item) => item[key]);
      return values.every((value): value is number => value !== null)
        ? Math.min(...values) : null;
    };
    const window = conservative("window");
    const input = conservative("input");
    if (window !== null || input !== null) resolved.set(model, { window, input });
  }
  return resolved;
}

/** Append numeric evidence to the exact existing menu, without adding or removing keys. */
export function withNativeContextEvidence(
  descriptions: Record<string, string>,
  limits: ReadonlyMap<string, ContextLimits>,
  estimatedInputTokens?: number,
  requestedOutputTokens?: number
): Record<string, string> {
  return Object.fromEntries(Object.entries(descriptions).map(([model, description]) => {
    const bound = limits.get(model);
    if (!bound) return [model, description];
    const facts = [
      ...(bound.window !== null ? [`declared execution context window ${bound.window} tokens`] : []),
      ...(bound.input !== null ? [`declared input cap ${bound.input} tokens`] : []),
    ];
    const fit = contextFit(bound, estimatedInputTokens, requestedOutputTokens);
    if (fit === "may_require_compaction")
      facts.push("estimated request may require context compaction or exceed the execution budget");
    if (fit === "fits_estimate") facts.push("estimated input and explicit output request fit the declared bounds; final payload not measured");
    return [model, facts.length ? `${description}; ${facts.join("; ")}` : description];
  }));
}
