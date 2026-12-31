import type { ProviderCandidate } from "../autoCombo/scoring.ts";
import type { RouterStrategy, RoutingContext, RoutingDecision } from "../autoCombo/routerStrategy.ts";

/**
 * Jev owns the model; the local scorer is permitted to choose only an account
 * within the already eligible routes of that model. If account scoring fails,
 * keep the semantic choice and retain the normal dispatch-time checks.
 */
export function selectNativeChoiceAccount(
  routes: ProviderCandidate[],
  context: RoutingContext,
  scorer: RouterStrategy
): RoutingDecision {
  const first = routes[0];
  if (!first) throw new Error("[decision] No eligible route for accepted native Choice");
  try {
    const picked = scorer.select(routes, context);
    if (routes.some((route) =>
      route.provider === picked.provider &&
      route.model === picked.model &&
      route.connectionId === picked.connectionId
    ) && Number.isFinite(picked.finalScore)) {
      return picked;
    }
  } catch {
    // A local account-scoring fault is not a failure of the semantic decision.
  }
  return {
    provider: first.provider,
    model: first.model,
    connectionId: first.connectionId,
    strategy: "rules",
    reason: "native account selection recovered within accepted model",
    candidatesConsidered: routes.length,
    finalScore: 0,
  };
}
