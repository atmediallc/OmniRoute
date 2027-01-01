import { AsyncLocalStorage } from "node:async_hooks";
import { parseModel } from "../model.ts";
import type { DecisionConfigResolution } from "./schema.ts";

export function isNativeJev(config: DecisionConfigResolution | undefined): boolean {
  return config?.valid === true && config.config.decider === "systemone";
}

export function getDecisionOnlyModels(config: DecisionConfigResolution | undefined): ReadonlySet<string> {
  return new Set(config?.valid && config.config.decider === "systemone"
    ? config.config.decisionOnlyModels ?? [] : []);
}

export function isDecisionOnlyModel(model: string, protectedModels: ReadonlySet<string>): boolean {
  if (protectedModels.has(model)) return true;
  const bare = parseModel(model).model || model;
  return protectedModels.has(bare) || [...protectedModels].some((id) =>
    (parseModel(id).model || id) === bare
  );
}

export function ordinaryDecisionCandidates<T extends { model: string }>(
  candidates: T[], protectedModels: ReadonlySet<string>
): T[] {
  return candidates.filter((candidate) => !isDecisionOnlyModel(candidate.model, protectedModels));
}

type Scope = { protectedModels: ReadonlySet<string>; chosen?: string; parent?: Scope };
const scope = new AsyncLocalStorage<Scope>();

/** Each nested invocation keeps all parent restrictions; authorization never leaks across requests. */
export function runWithDecisionPolicy<T>(protectedModels: ReadonlySet<string>, run: () => T): T {
  if (!protectedModels.size && !scope.getStore()) return run();
  return scope.run({ protectedModels, parent: scope.getStore() }, run);
}

export function authorizeDecisionModel(model: string | undefined): void {
  const active = scope.getStore();
  if (active) active.chosen = model;
}

export function isDecisionDispatchAllowed(model: string): boolean {
  for (let active = scope.getStore(); active; active = active.parent) {
    if (!isDecisionOnlyModel(model, active.protectedModels)) continue;
    if (!active.chosen || (model !== active.chosen &&
      (parseModel(model).model || model) !== active.chosen)) return false;
  }
  return true;
}

/** Family recovery is not a new Choice. Never introduce a protected model through it. */
export function isDecisionFamilyAllowed(model: string): boolean {
  for (let active = scope.getStore(); active; active = active.parent) {
    if (isDecisionOnlyModel(model, active.protectedModels)) return false;
  }
  return true;
}
