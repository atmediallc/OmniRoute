/**
 * Auto-combo candidate cost resolution (#15546).
 *
 * The scorer min-max normalises `costPer1MTokens` across the pool. A model with
 * no pricing row used to default to a flat $1/M, which sits near the bottom of a
 * pool that contains $20-$40/M frontier models, so genuinely UNPRICED models
 * looked almost free and won cost-weighted routes. We now treat an unpriced
 * model neutrally: it takes the median blended cost of the priced models in the
 * same pool (so it neither wins nor loses on cost), and only falls back to 1
 * when nothing in the pool is priced (every candidate then ties anyway).
 */

/** Share of output tokens assumed when blending input/output prices. */
export const OUTPUT_TOKEN_RATIO = 0.4;
const NO_PRICING_FALLBACK = 1;

export interface TokenPricing {
  input: number;
  output?: number;
  cached?: number;
  reasoning?: number;
}
export type PricingLookup = (
  provider: string,
  model: string
) => Promise<{ input?: unknown; output?: unknown; cached?: unknown; reasoning?: unknown } | null | undefined>;

export interface CostKey {
  provider: string;
  model: string;
}

export const costKey = (provider: string, model: string): string => `${provider}/${model}`;

function rate(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}
function parsePricing(pricing: Awaited<ReturnType<PricingLookup>>): TokenPricing | undefined {
  const input = rate(pricing?.input);
  if (input === undefined) return undefined;
  return {
    input,
    output: rate(pricing?.output),
    cached: rate(pricing?.cached),
    reasoning: rate(pricing?.reasoning),
  };
}
function blend(pricing: TokenPricing): number {
  return pricing.output === undefined
    ? pricing.input
    : pricing.input * (1 - OUTPUT_TOKEN_RATIO) + pricing.output * OUTPUT_TOKEN_RATIO;
}
export async function lookupCandidatePricing(
  provider: string,
  model: string,
  getPricing: PricingLookup
): Promise<TokenPricing | undefined> {
  try {
    const exact = parsePricing(await getPricing(provider, model));
    if (exact) return exact;
    const bare = model.includes("/") ? model.split("/").pop() || model : model;
    return bare !== model ? parsePricing(await getPricing(provider, bare)) : undefined;
  } catch {
    return undefined;
  }
}
export async function lookupBlendedCandidateCost(
  provider: string,
  model: string,
  getPricing: PricingLookup
): Promise<number | null> {
  const pricing = await lookupCandidatePricing(provider, model, getPricing);
  return pricing ? blend(pricing) : null;
}

/** Estimate an uncached request without inventing a cache hit or output rate. */
export function estimateCatalogRequestCost(
  pricing: TokenPricing | undefined,
  inputTokens: number,
  outputTokens: number
): number | undefined {
  if (
    !pricing || pricing.output === undefined ||
    !Number.isFinite(inputTokens) || inputTokens <= 0 ||
    !Number.isFinite(outputTokens) || outputTokens < 0
  ) return undefined;
  const input = rate(pricing.input);
  const output = rate(pricing.output);
  if (input === undefined || output === undefined) return undefined;
  // Conservative treatment of unknown reasoning breakdown.
  const usd = (inputTokens * input + outputTokens * Math.max(output, rate(pricing.reasoning) ?? output)) / 1_000_000;
  return Number.isFinite(usd) ? usd : undefined;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Blended $/1M per `provider/model`; unpriced entries get the priced-pool median. */
export async function resolvePoolCosts(
  items: CostKey[],
  getPricing: PricingLookup,
  profiles?: Map<string, TokenPricing>
): Promise<Map<string, number>> {
  const unique = new Map<string, CostKey>();
  for (const item of items) unique.set(costKey(item.provider, item.model), item);
  const entries = await Promise.all(
    [...unique.entries()].map(
      async ([key, item]) => {
        const pricing = await lookupCandidatePricing(item.provider, item.model, getPricing);
        if (pricing) profiles?.set(key, pricing);
        return [key, pricing ? blend(pricing) : null] as const;
      }
    )
  );
  const priced = entries.filter((e): e is readonly [string, number] => e[1] !== null);
  const neutral = priced.length > 0 ? median(priced.map((e) => e[1])) : NO_PRICING_FALLBACK;
  return new Map(entries.map(([key, cost]) => [key, cost ?? neutral]));
}
