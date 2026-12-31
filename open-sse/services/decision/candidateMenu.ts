/** Bounded native Choice menu: preserve membership; diversify only on overflow. */
type Candidate = {
  model: string;
  provider?: string;
  costPer1MTokens?: number;
  pricingSource?: "catalog" | "unknown";
};
type Preferences = {
  economyModel?: string;
  strategicModel?: string;
  modelRoles?: Record<string, string>;
};

export function selectNativeMenu(
  candidates: readonly Candidate[],
  limit: number,
  preferences: Preferences
): string[] {
  const unique = new Map<string, Candidate>();
  for (const candidate of candidates) {
    if (!unique.has(candidate.model)) unique.set(candidate.model, candidate);
  }
  const ids = [...unique.keys()];
  if (ids.length <= limit) return ids;

  const selected = new Set<string>();
  const providers = new Set<string>();
  const add = (id: string | undefined) => {
    if (id === undefined || selected.size >= limit || !unique.has(id)) return;
    selected.add(id);
    const provider = unique.get(id)?.provider;
    if (provider) providers.add(provider);
  };
  const roles = preferences.modelRoles ?? {};
  const roleOf = (id: string) => Object.hasOwn(roles, id) ? roles[id] :
    id === preferences.economyModel && id === preferences.strategicModel ? "both" :
    id === preferences.economyModel ? "economy" :
    id === preferences.strategicModel ? "strategic" : undefined;

  // Reserve representation, not a winning model or a traffic quota.
  for (const role of ["economy", "strategic", "advanced", "large-scale", "specialist", "research"]) {
    if (selected.size >= limit) break;
    const matching = ids.filter(id => roleOf(id) === role ||
      ((role === "economy" || role === "strategic") && roleOf(id) === "both"));
    if (!matching.some(id => selected.has(id))) add(matching[0]);
  }

  // Keep a known low-cost option if capacity remains. Unknown is never free.
  let cheapest: Candidate | undefined;
  for (const candidate of candidates) {
    const cost = candidate.costPer1MTokens;
    if (candidate.pricingSource !== "catalog" || typeof cost !== "number" ||
        !Number.isFinite(cost) || cost < 0) continue;
    if (!cheapest || cost < cheapest.costPer1MTokens!) cheapest = candidate;
  }
  add(cheapest?.model);
  for (const [id, candidate] of unique) {
    if (selected.size >= limit) break;
    if (candidate.provider && !providers.has(candidate.provider)) add(id);
  }
  for (const id of ids) {
    if (selected.size >= limit) break;
    add(id);
  }
  // Keep the established pool order for all retained entries.
  return ids.filter(id => selected.has(id));
}
