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
  const available = (route: Route) => route.circuitBreakerState !== "OPEN" &&
    !route.statusPenalty && !route.nativeCooldownActive &&
    !(readableQuota(route) && route.quotaRemaining === 0);
  const firstExcluded = routes.findIndex((route) => !available(route));
  if (firstExcluded === -1) return routes;
  const usable = routes.slice(0, firstExcluded);
  for (let i = firstExcluded + 1; i < routes.length; i++) {
    if (available(routes[i])) usable.push(routes[i]);
  }
  return usable.length ? usable : routes;
}

type OperationalSummary = {
  routes: number;
  hasEvidence: boolean;
  known: number;
  zero: number;
  bestQuota: number;
  bestP95: number;
  bestMean: number;
  bestUnspecified: number;
  cooling: number;
  statusPenalized: number;
  quotaPenalized: number;
  open: number;
};

function newSummary(): OperationalSummary {
  return { routes: 0, hasEvidence: false, known: 0, zero: 0, bestQuota: -1,
    bestP95: Infinity, bestMean: Infinity, bestUnspecified: Infinity,
    cooling: 0, statusPenalized: 0, quotaPenalized: 0, open: 0 };
}

export function withNativeOperationalEvidence(
  options: Record<string, string>, candidates: readonly Route[]
): Record<string, string> {
  // One pass and constant-size accumulators per model, not arrays of accounts.
  const groups = new Map<string, OperationalSummary>();
  for (const route of candidates) {
    if (!Object.hasOwn(options, route.model)) continue;
    let summary = groups.get(route.model);
    if (!summary) { summary = newSummary(); groups.set(route.model, summary); }
    summary.routes++;
    const readable = readableQuota(route);
    const open = route.circuitBreakerState === "OPEN";
    const measured = route.latencyAssumed === false &&
      Number.isFinite(route.p95LatencyMs) && route.p95LatencyMs > 0;
    summary.hasEvidence ||= route.quotaReadingKnown !== undefined || measured ||
      Boolean(route.statusPenalty || route.quotaSoftPenalty || route.nativeCooldownActive || open);
    if (readable) { summary.known++; if (route.quotaRemaining === 0) summary.zero++; }
    if (route.statusPenalty) summary.statusPenalized++;
    if (route.quotaSoftPenalty) summary.quotaPenalized++;
    if (open) summary.open++;
    if (route.nativeCooldownActive) summary.cooling++;
    if (route.statusPenalty || route.nativeCooldownActive || open) continue;
    if (readable) summary.bestQuota = Math.max(summary.bestQuota, route.quotaRemaining);
    if (!measured || (readable && route.quotaRemaining === 0)) continue;
    if (route.latencyStatistic === "p95") summary.bestP95 = Math.min(summary.bestP95, route.p95LatencyMs);
    else if (route.latencyStatistic === "mean") summary.bestMean = Math.min(summary.bestMean, route.p95LatencyMs);
    else summary.bestUnspecified = Math.min(summary.bestUnspecified, route.p95LatencyMs);
  }
  const formatLatency = (value: number) => Math.round(value) + " ms";
  return Object.fromEntries(Object.entries(options).map(([model, description]) => {
    const s = groups.get(model);
    if (!s?.hasEvidence) return [model, description];
    const headroom = s.bestQuota >= 0 ? Number(s.bestQuota.toPrecision(3)) + "%" : "unknown";
    const facts = [
      "best reported quota headroom among non-penalized routes " + headroom,
      "quota readings " + s.known + "/" + s.routes,
    ];
    if (s.zero) facts.push("reported zero-quota routes " + s.zero);
    if (s.statusPenalized) facts.push("status-penalized routes " + s.statusPenalized);
    if (s.quotaPenalized) facts.push("soft quota-penalized routes " + s.quotaPenalized);
    if (s.open) facts.push("open circuit routes " + s.open);
    if (s.cooling) facts.push("routes in observed cooldown " + s.cooling);
    if (Number.isFinite(s.bestP95)) facts.push("best measured p95 latency " + formatLatency(s.bestP95));
    if (Number.isFinite(s.bestMean)) facts.push("best measured mean latency " + formatLatency(s.bestMean));
    if (Number.isFinite(s.bestUnspecified))
      facts.push("other measured latency (statistic unspecified) " + formatLatency(s.bestUnspecified));
    return [model, description + "; operational snapshot: " + facts.join("; ") + "."];
  }));
}
