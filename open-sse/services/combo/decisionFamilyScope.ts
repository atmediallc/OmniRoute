/** Scope inline model-family recovery to the same decision-only policy as the combo. */
import { AsyncLocalStorage } from "node:async_hooks";
import { parseModel } from "../model.ts";

const scope = new AsyncLocalStorage<ReadonlySet<string>>();

export function isDecisionOnlyTarget(modelStr: string, restricted: ReadonlySet<string>): boolean {
  return restricted.has(modelStr) || restricted.has(parseModel(modelStr).model || modelStr);
}

/** Never widen a parent policy during nested dispatch. */
export function withDecisionOnlyFamilyScope<T>(restricted: ReadonlySet<string>, dispatch: () => T): T {
  if (!restricted.size) return dispatch();
  return scope.run(new Set([...(scope.getStore() ?? []), ...restricted]), dispatch);
}

/** The current model remains legal; an inline substitution cannot enter a decision-only model. */
export function isFamilyCandidateAllowedByDecision(model: string): boolean {
  const restricted = scope.getStore();
  return !restricted || !isDecisionOnlyTarget(model, restricted);
}
