/** Aggregate operational snapshots by semantic model. No account identifiers leave the process. */
import type { ProviderCandidate } from "../autoCombo/scoring.ts";

type Route = ProviderCandidate & { statusPenalty?: boolean; quotaSoftPenalty?: boolean };

function readableQuota(route: Route): boolean {
  return route.quotaReadingKnown === true &&
    Number.isFinite(route.quotaRemaining) && route.quotaRemaining >= 0 && route.quotaRemaining <= 100;
}

/** Primary selection only: never turn advisory quota into a permanent ban.
 * Keep unknown readings eligible, and let normal recovery handle an all-affected pool. */
export function preferAvailableNativeRoutes<T extends Route>(routes: T[]): T[] {
  const usable = routes.filter((route) => route.circuitBreakerState !== "OPEN" &&
    !route.statusPenalty && !(readableQuota(route) && route.quotaRemaining === 0));
  return usable.length ? usable : routes;
}

export function withNativeOperationalEvidence(
  options: Record<string, string>, candidates: readonly Route[]
): Record<string, string> {
  const groups = new Map<string, Route[]>();
  for (const candidate of candidates) {
    if (!Object.hasOwn(options, candidate.model)) continue;
    const group = groups.get(candidate.model);
    if (group) group.push(candidate);
    else groups.set(candidate.model, [candidate]);
  }
  return Object.fromEntries(Object.entries(options).map(([model, description]) => {
    const routes = groups.get(model) ?? [];
    if (!routes.some((route) => route.quotaReadingKnown !== undefined ||
        route.latencyAssumed === false || route.statusPenalty === true || route.quotaSoftPenalty === true ||
        route.circuitBreakerState === "OPEN")) {
      return [model, description];
    }
    let known = 0;
    let zero = 0;
    let bestQuota = -1;
    let bestLatency = Infinity;
    let statusPenalized = 0;
    let quotaPenalized = 0;
    let open = 0;
    for (const route of routes) {
      const readable = readableQuota(route);
      if (readable) { known++; if (route.quotaRemaining === 0) zero++; }
      if (route.statusPenalty) statusPenalized++;
      if (route.quotaSoftPenalty) quotaPenalized++;
      if (route.circuitBreakerState === "OPEN") open++;
      if (route.statusPenalty || route.circuitBreakerState === "OPEN") continue;
      if (readable) bestQuota = Math.max(bestQuota, route.quotaRemaining);
      if (!(readable && route.quotaRemaining === 0) && route.latencyAssumed === false &&
          Number.isFinite(route.p95LatencyMs) && route.p95LatencyMs > 0) {
        bestLatency = Math.min(bestLatency, route.p95LatencyMs);
      }
    }
    const headroom = bestQuota >= 0 ? Number(bestQuota.toPrecision(3)) + "%" : "unknown";
    const measured = Number.isFinite(bestLatency) ? Math.round(bestLatency) + " ms" : "unknown";
    return [model, description + "; operational snapshot: " +
      "best reported quota headroom among non-penalized routes " + headroom +
      "; quota readings " + known + "/" + routes.length +
      "; reported zero-quota routes " + zero +
      "; status-penalized routes " + statusPenalized +
      "; soft quota-penalized routes " + quotaPenalized +
      "; open circuit routes " + open +
      "; best measured p95 latency " + measured +
      ". Snapshot may be stale; unknown is not zero or unlimited."];
  }));
}
