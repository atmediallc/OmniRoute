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

function modelId(address: string): string {
  return parseModel(address).model || address;
}

function compileProtectedModels(models: ReadonlySet<string>): ReadonlySet<string> {
  return new Set([...models].flatMap((model) => [model, modelId(model)]));
}

function isProtected(address: string, models: ReadonlySet<string>): boolean {
  return models.size > 0 && (models.has(address) || models.has(modelId(address)));
}

/** Compile once per routing pass, rather than parsing every policy ID per candidate. */
export function createDecisionOnlyMatcher(protectedModels: ReadonlySet<string>): (model: string) => boolean {
  const ids = compileProtectedModels(protectedModels);
  return (model) => isProtected(model, ids);
}

export function isDecisionOnlyModel(model: string, protectedModels: ReadonlySet<string>): boolean {
  return createDecisionOnlyMatcher(protectedModels)(model);
}

export function ordinaryDecisionCandidates<T extends { model: string }>(
  candidates: T[], protectedModels: ReadonlySet<string>
): T[] {
  if (!protectedModels.size) return candidates;
  const isOnly = createDecisionOnlyMatcher(protectedModels);
  return candidates.filter((candidate) => !isOnly(candidate.model));
}

type Scope = {
  protectedModels: ReadonlySet<string>;
  native: boolean;
  admittedModels?: ReadonlySet<string>;
  expectedModel?: string;
  chosen?: string;
  parent?: Scope;
};
const scope = new AsyncLocalStorage<Scope>();

/** Nested invocations keep all parent restrictions. Even an unprotected native pool is bounded. */
export function runWithDecisionPolicy<T>(
  protectedModels: ReadonlySet<string>, run: () => T, native = false
): T {
  const parent = scope.getStore();
  if (!native && !protectedModels.size && !parent) return run();
  return scope.run({ protectedModels: compileProtectedModels(protectedModels), native, parent }, run);
}

export function authorizeDecisionModel(model: string | undefined): void {
  const active = scope.getStore();
  if (active) active.chosen = model;
}

/** Install the final, vetted dispatch pool (after compatibility, pin and call-budget filtering). */
export function restrictDecisionDispatchModels(addresses: Iterable<string>): void {
  const active = scope.getStore();
  if (!active?.native) return;
  const next = new Set(Array.from(addresses, modelId));
  const previous = active.admittedModels;
  active.admittedModels = previous ? new Set([...previous].filter((id) => next.has(id))) : next;
}

export function hasDecisionPolicy(): boolean {
  return scope.getStore() !== undefined;
}

/** Each explicit attempt gets its own expected identity; an override is not a fallback. */
export function runWithDecisionTarget<T>(address: string, run: () => T): T {
  const parent = scope.getStore();
  for (let active = parent; active; active = active.parent) {
    if (active.native) {
      return scope.run({ protectedModels: new Set<string>(), native: false, expectedModel: modelId(address), parent }, run);
    }
  }
  return run();
}

function allowsModel(active: Scope, address: string, id: string): boolean {
  if (active.expectedModel !== undefined && active.expectedModel !== id) return false;
  if (active.native && !active.admittedModels?.has(id)) return false;
  const protectedModel = active.protectedModels.has(address) || active.protectedModels.has(id);
  return !protectedModel || active.chosen === id;
}

export function isDecisionDispatchAllowed(model: string): boolean {
  let active = scope.getStore();
  if (!active) return true;
  const id = modelId(model);
  for (; active; active = active.parent) {
    if (!allowsModel(active, model, id)) return false;
  }
  return true;
}

/** Resolve aliases/defaults first. The actual provider model ID is already bare, including namespaces. */
export function isDecisionResolvedDispatchAllowed(provider: string, model: string): boolean {
  for (let active = scope.getStore(); active; active = active.parent) {
    if (!allowsModel(active, `${provider}/${model}`, model)) return false;
  }
  return true;
}

/** Native model changes go through the explicit vetted fallback list, not an implicit family hop. */
export function isDecisionFamilyAllowed(model: string): boolean {
  for (let active = scope.getStore(); active; active = active.parent) {
    if (active.native || isProtected(model, active.protectedModels)) return false;
  }
  return true;
}
