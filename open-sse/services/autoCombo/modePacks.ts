/**
 * Mode Packs — Pre-defined weight profiles for Auto-Combo scoring.
 *
 * Each pack optimizes for a different priority:
 *   - ship-fast:       Prioritize latency and health
 *   - cost-saver:      Prioritize cost efficiency
 *   - quality-first:   Prioritize task fitness and stability (highest quality weight, 0.03)
 *   - offline-friendly: Prioritize quota availability
 *   - reliability-first: Prioritize health+stability (highest reliability weight, 0.04)
 *   - chaos-mode:      Fault-injection — health > stability > taskFit
 */

import type { ScoringWeights } from "./scoring";

export const MODE_PACKS: Record<string, ScoringWeights> = {
  // Prioritize latency → health. tierPriority replaces 0.05 from stability.
  // tierAffinity/specificityMatch stay at 0 (manifest-routing-only weights).
  "ship-fast": {
    quota: 0.1133,
    health: 0.2667,
    costInv: 0.0276,
    latencyInv: 0.3048,
    taskFit: 0.0952,
    stability: 0,
    tierPriority: 0.0376,
    tierAffinity: 0,
    specificityMatch: 0,
    contextAffinity: 0.0095,
    sessionAvailability: 0.0476,
    resetWindowAffinity: 0,
    connectionDensity: 0.0476,
    quality: 0.02,
    reliability: 0.03,
  },
  // Prioritize cost. tierPriority replaces 0.05 from stability.
  "cost-saver": {
    quota: 0.1133,
    health: 0.181,
    costInv: 0.3324,
    latencyInv: 0.0476,
    taskFit: 0.0952,
    stability: 0.0476,
    tierPriority: 0.0376,
    tierAffinity: 0,
    specificityMatch: 0,
    contextAffinity: 0,
    sessionAvailability: 0.0476,
    resetWindowAffinity: 0,
    connectionDensity: 0.0476,
    quality: 0.02,
    reliability: 0.03,
  },
  // Opt-in coding profile; preserve all existing mode packs.
  "agentic-coding": {
    quota: 0.1,
    health: 0.15,
    costInv: 0.2,
    latencyInv: 0.03,
    taskFit: 0.25,
    stability: 0.02,
    tierPriority: 0.01,
    tierAffinity: 0,
    specificityMatch: 0,
    contextAffinity: 0.02,
    cacheAffinity: 0.03,
    sessionAvailability: 0.01,
    resetWindowAffinity: 0,
    connectionDensity: 0,
    quality: 0.1,
    reliability: 0.08,
  },
  // Opt-in quality/cost policies. Eligibility remains a separate hard gate.
  "quality-cost-balanced": {
    quota: 0.03,
    health: 0.05,
    costInv: 0.3,
    latencyInv: 0.05,
    taskFit: 0.15,
    stability: 0,
    tierPriority: 0,
    tierAffinity: 0,
    specificityMatch: 0,
    contextAffinity: 0,
    cacheAffinity: 0.05,
    sessionAvailability: 0,
    resetWindowAffinity: 0,
    connectionDensity: 0,
    quality: 0.35,
    reliability: 0.02,
  },
  "quality-cost-economy": {
    quota: 0.03,
    health: 0.05,
    costInv: 0.4,
    latencyInv: 0.05,
    taskFit: 0.15,
    stability: 0,
    tierPriority: 0,
    tierAffinity: 0,
    specificityMatch: 0,
    contextAffinity: 0,
    cacheAffinity: 0.05,
    sessionAvailability: 0,
    resetWindowAffinity: 0,
    connectionDensity: 0,
    quality: 0.25,
    reliability: 0.02,
  },
  "quality-cost-quality": {
    quota: 0.03,
    health: 0.05,
    costInv: 0.15,
    latencyInv: 0.02,
    taskFit: 0.2,
    stability: 0,
    tierPriority: 0,
    tierAffinity: 0,
    specificityMatch: 0,
    contextAffinity: 0,
    cacheAffinity: 0.03,
    sessionAvailability: 0,
    resetWindowAffinity: 0,
    connectionDensity: 0,
    quality: 0.5,
    reliability: 0.02,
  },
  // Prioritize task fitness. tierPriority replaces 0.05 from latencyInv.
  "quality-first": {
    quota: 0.0752,
    health: 0.1714,
    costInv: 0.0276,
    latencyInv: 0.0476,
    taskFit: 0.3524,
    stability: 0.1429,
    tierPriority: 0.0276,
    tierAffinity: 0,
    specificityMatch: 0,
    contextAffinity: 0,
    sessionAvailability: 0.0476,
    resetWindowAffinity: 0,
    connectionDensity: 0.0476,
    quality: 0.03,
    reliability: 0.03,
  },
  // Prioritize quota availability. tierPriority replaces 0.05 from taskFit.
  "offline-friendly": {
    quota: 0.3324,
    health: 0.2667,
    costInv: 0.0752,
    latencyInv: 0.0476,
    taskFit: 0,
    stability: 0.0952,
    tierPriority: 0.0376,
    tierAffinity: 0,
    specificityMatch: 0,
    contextAffinity: 0,
    sessionAvailability: 0.0476,
    resetWindowAffinity: 0,
    connectionDensity: 0.0476,
    quality: 0.02,
    reliability: 0.03,
  },
  // #4235 `:reliable` — prioritize healthy, low-variance providers (high availability).
  // health (circuit-breaker) + stability (latency std-dev) dominate; weights sum to ~1.0
  // (re-normalized after #8940 added sessionAvailability without rebalancing — #9985).
  "reliability-first": {
    quota: 0.1133,
    health: 0.3524,
    costInv: 0.0181,
    latencyInv: 0.0476,
    taskFit: 0.0952,
    stability: 0.1905,
    tierPriority: 0.0276,
    tierAffinity: 0,
    specificityMatch: 0,
    contextAffinity: 0,
    sessionAvailability: 0.0476,
    resetWindowAffinity: 0,
    connectionDensity: 0.0476,
    quality: 0.02,
    reliability: 0.04,
  },
  // Chaos mode — priority: health > stability > taskFit > latency.
  // Selects top-N healthy providers for parallel dispatch. Favors providers with
  // closed circuit breakers, low latency variance, and high task fitness.
  // quota weight reduced (chaos fans out in parallel, quota diversity is secondary
  // to picking the most stable providers); connectionDensity boosted slightly to
  // prefer providers with multiple accounts (more resilient to per-account rate limits).
  "chaos-mode": {
    quota: 0.0376,
    health: 0.4,
    costInv: 0.014,
    latencyInv: 0.0186,
    taskFit: 0.1905,
    stability: 0.1714,
    tierPriority: 0.004,
    tierAffinity: 0,
    specificityMatch: 0,
    contextAffinity: 0.0186,
    sessionAvailability: 0.0476,
    resetWindowAffinity: 0,
    connectionDensity: 0.0476,
    quality: 0.02,
    reliability: 0.03,
  },
};

/**
 * Get a mode pack by name, falling back to default weights.
 */
export function getModePack(name: string): ScoringWeights | undefined {
  return Object.hasOwn(MODE_PACKS, name) ? MODE_PACKS[name] : undefined;
}

/**
 * Get all available mode pack names.
 */
export function getModePackNames(): string[] {
  return Object.keys(MODE_PACKS);
}

/** Named custom profiles use persisted weights, not a fixed pack. */
export function isEditableCodingPack(name: unknown): boolean {
  return (
    name === "agentic-coding" ||
    name === "agentic-coding-custom" ||
    [
      "quality-cost-balanced",
      "quality-cost-economy",
      "quality-cost-quality",
      "quality-cost-custom",
    ].includes(name as string)
  );
}
export function codingPackDefaults(name: string): ScoringWeights | undefined {
  if (name === "agentic-coding-custom") return MODE_PACKS["agentic-coding"];
  if (name === "quality-cost-custom") return MODE_PACKS["quality-cost-balanced"];
  return isEditableCodingPack(name) ? MODE_PACKS[name] : undefined;
}

/** Shared preset resolution for runtime and preview. Legacy custom packs retain
 * their original partial-weight behavior; named coding profiles inherit their
 * documented defaults when persisted weights are missing or incomplete. */
export function resolveModePackWeights(
  name: string | undefined,
  configured?: Partial<ScoringWeights>
): Partial<ScoringWeights> | undefined {
  if (!name) return configured;
  const fixed = getModePack(name);
  if (fixed) return fixed;
  const defaults = codingPackDefaults(name);
  if (!defaults) return configured;
  const merged = { ...defaults, ...configured };
  const total = Object.values(merged).reduce(
    (sum, value) => sum + (Number.isFinite(value) && value > 0 ? value : 0),
    0
  );
  return total > 0 && Number.isFinite(total) ? merged : defaults;
}
