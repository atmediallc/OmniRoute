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

function targetKey(provider: string | null, id: string): string {
  return JSON.stringify([provider, id]);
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
  admittedTargets?: ReadonlySet<string>;
  expectedModel?: string;
  expectedProvider?: string | null;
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
  const next = new Set<string>();
  const targets = new Set<string>();
  for (const address of addresses) {
    const parsed = parseModel(address);
    const id = parsed.model || address;
    next.add(id);
    targets.add(targetKey(parsed.provider, id));
  }
  const previous = active.admittedModels;
  const previousTargets = active.admittedTargets;
  active.admittedModels = previous ? new Set([...previous].filter((id) => next.has(id))) : next;
  active.admittedTargets = previousTargets ? new Set([...previousTargets].filter((key) => targets.has(key))) : targets;
}

export function hasDecisionPolicy(): boolean {
  return scope.getStore() !== undefined;
}

/** Each explicit attempt gets its own expected identity; an override is not a fallback. */
export function runWithDecisionTarget<T>(address: string, run: () => T): T {
  const parent = scope.getStore();
  for (let active = parent; active; active = active.parent) {
    if (active.native) {
      const parsed = parseModel(address);
      return scope.run({ protectedModels: new Set<string>(), native: false, expectedModel: parsed.model || address, expectedProvider: parsed.provider, parent }, run);
    }
  }
  return run();
}

function allowsModel(active: Scope, address: string, id: string, provider: string | null): boolean {
  if (active.expectedModel !== undefined && active.expectedModel !== id) return false;
  if (active.expectedProvider && provider !== active.expectedProvider) return false;
  if (active.native && (!active.admittedModels?.has(id) ||
    (!active.admittedTargets?.has(targetKey(provider, id)) && !active.admittedTargets?.has(targetKey(null, id))))) return false;
  const protectedModel = active.protectedModels.has(address) || active.protectedModels.has(id);
  return !protectedModel || active.chosen === id;
}

export function isDecisionDispatchAllowed(model: string): boolean {
  let active = scope.getStore();
  if (!active) return true;
  const parsed = parseModel(model);
  const id = parsed.model || model;
  for (; active; active = active.parent) {
    if (!allowsModel(active, model, id, parsed.provider)) return false;
  }
  return true;
}

/** Server-side evidence from the existing catalog resolver, never from the request body. */
export type DecisionEffortResolution = {
  source: string;
  provider: string;
  model: string;
  effort: string;
};

/**
 * The vetted Step is the authorization identity. Its resolved wire model may
 * differ only through a proved, same-provider effort fold. Do not canonicalize
 * the whole pool: that would authorize sibling variants or unrelated fallbacks.
 */
export function isDecisionResolvedDispatchAllowed(
  provider: string,
  model: string,
  resolution?: DecisionEffortResolution
): boolean {
  const current = scope.getStore();
  if (!current) return true;
  let address = `${provider}/${model}`;
  let id = model;
  if (resolution?.provider === provider && resolution.model === model && resolution.effort) {
    const parsed = parseModel(resolution.source);
    const original = parsed.model;
    const effort = resolution.effort;
    // Metadata proves the fold; exact spelling additionally prevents a stale
    // resolver result from granting permission to a different requested variant.
    if (parsed.provider === provider && original &&
      (original === `${model}-${effort}` || original === `${model} (${effort})` || original === `${model}(${effort})`)) {
      let attempted = false;
      for (let active: Scope | undefined = current; active; active = active.parent) {
        if (active.expectedModel !== undefined) {
          attempted = active.expectedModel === original && active.expectedProvider === provider;
          break;
        }
      }
      if (attempted) {
        address = resolution.source;
        id = original;
      }
    }
  }
  for (let active: Scope | undefined = current; active; active = active.parent) {
    if (!allowsModel(active, address, id, provider)) return false;
    // An ordinary variant must not bypass a separately protected wire model.
    if (id !== model &&
      (active.protectedModels.has(model) || active.protectedModels.has(`${provider}/${model}`)) &&
      active.chosen !== id && active.chosen !== model) return false;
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
