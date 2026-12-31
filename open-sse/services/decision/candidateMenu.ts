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

const ROLE_ORDER = ["economy", "strategic", "advanced", "large-scale", "specialist", "research"] as const;

export function selectNativeMenu(
  candidates: readonly Candidate[],
  limit: number,
  preferences: Preferences
): string[] {
  // The common path needs no role or provider indexing.
  const ids = new Set<string>();
  for (const candidate of candidates) ids.add(candidate.model);
  if (ids.size <= limit) return [...ids];

  const selected = new Set<string>();
  const providers = new Set<string>();
  const roles = preferences.modelRoles ?? {};
  const firstByRole = new Map<string, string>();
  const both = new Set<string>();
  const routes = new Map<string, Set<string>>();
  for (const id of ids) {
    const role = Object.hasOwn(roles, id) ? roles[id] :
      id === preferences.economyModel && id === preferences.strategicModel ? "both" :
      id === preferences.economyModel ? "economy" :
      id === preferences.strategicModel ? "strategic" : undefined;
    if (role === "both") {
      both.add(id);
      if (!firstByRole.has("economy")) firstByRole.set("economy", id);
      if (!firstByRole.has("strategic")) firstByRole.set("strategic", id);
    } else if (role && !firstByRole.has(role)) firstByRole.set(role, id);
  }
  const add = (id: string | undefined) => {
    if (id !== undefined && selected.size < limit) selected.add(id);
  };
  for (const role of ROLE_ORDER) {
    if ((role === "economy" || role === "strategic") &&
        [...selected].some(id => both.has(id))) continue;
    add(firstByRole.get(role));
    if (selected.size >= limit) break;
  }

  // Do not build route indexes or scan prices if roles fill the menu.
  if (selected.size < limit) {
    let cheapest: Candidate | undefined;
    for (const candidate of candidates) {
      if (candidate.provider) {
        let group = routes.get(candidate.model);
        if (!group) routes.set(candidate.model, (group = new Set()));
        group.add(candidate.provider);
      }
      const cost = candidate.costPer1MTokens;
      if (candidate.pricingSource !== "catalog" || typeof cost !== "number" ||
          !Number.isFinite(cost) || cost < 0) continue;
      if (!cheapest || cost < cheapest.costPer1MTokens!) cheapest = candidate;
    }
    add(cheapest?.model);
    const recordProviders = (id: string) => {
      for (const provider of routes.get(id) ?? []) providers.add(provider);
    };
    for (const id of selected) recordProviders(id);
    for (const id of ids) {
      if (selected.size >= limit) break;
      if (selected.has(id)) continue;
      const group = routes.get(id);
      if (!group) continue;
      for (const provider of group) {
        if (!providers.has(provider)) {
          add(id);
          recordProviders(id);
          break;
        }
      }
    }
    for (const id of ids) {
      if (selected.size >= limit) break;
      add(id);
    }
  }
  // Preserve the original order of retained semantic choices.
  return [...ids].filter(id => selected.has(id));
}
