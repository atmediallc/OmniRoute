/** Aggregate operational snapshots by semantic model. No account identifiers leave the process. */
import type { ProviderCandidate } from "../autoCombo/scoring.ts";

type Route = ProviderCandidate & { statusPenalty?: boolean; quotaSoftPenalty?: boolean };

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
        route.latencyAssumed === false || route.statusPenalty === true || route.quotaSoftPenalty === true)) {
      return [model, description];
    }
    const known = routes.filter((route) => route.quotaReadingKnown === true &&
      Number.isFinite(route.quotaRemaining) && route.quotaRemaining >= 0 && route.quotaRemaining <= 100);
    const healthy = known.filter((route) => !route.statusPenalty && route.circuitBreakerState !== "OPEN");
    const headroom = healthy.length
      ? Math.round(Math.max(...healthy.map((route) => route.quotaRemaining))) + "%"
      : "unknown";
    const latency = routes.filter((route) => route.latencyAssumed === false &&
      Number.isFinite(route.p95LatencyMs) && route.p95LatencyMs > 0 &&
      !route.statusPenalty && route.circuitBreakerState !== "OPEN");
    const measured = latency.length
      ? Math.round(Math.min(...latency.map((route) => route.p95LatencyMs))) + " ms"
      : "unknown";
    return [model, description + "; operational snapshot: " +
      "best reported quota headroom among non-penalized routes " + headroom +
      "; quota readings " + known.length + "/" + routes.length +
      "; reported zero-quota routes " + known.filter((route) => route.quotaRemaining === 0).length +
      "; status-penalized routes " + routes.filter((route) => route.statusPenalty).length +
      "; soft quota-penalized routes " + routes.filter((route) => route.quotaSoftPenalty).length +
      "; best measured p95 latency " + measured +
      ". Snapshot may be stale; unknown is not zero or unlimited."];
  }));
}
