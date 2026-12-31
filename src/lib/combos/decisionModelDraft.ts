/**
 * Combo-builder draft helpers for the `decision` router's `config.decision` block
 * (adapted from #18555). Client-safe. Values are kept as typed (the combo schema trims on
 * save); blank fields and empty descriptions are dropped so `.strict()` limits only count
 * what the operator actually set. There is no API-key field: the credential is a stored
 * connection (`connectionId`) or the OMNIROUTE_DECISION_API_KEY environment variable.
 */

import { taskIntelligenceConfigSchema, type TaskIntelligenceConfig } from "@omniroute/open-sse/services/decision/taskIntelligenceConfig.ts";

export const DECISION_ROUTER_STRATEGY = "decision";
export const DECISION_DECIDERS = ["systemone", "http", "combo-model"] as const;
export const DECISION_WIRE_OPTIONS = ["systemone", "openai-chat"] as const;
export const MAX_DECISION_DESCRIPTIONS = 50;
export const MAX_DECISION_DESCRIPTION_KEY_CHARS = 300;
export const MAX_DECISION_DESCRIPTION_CHARS = 1_000;
export const MAX_DECISION_PROMPT_CHARS = 8_000;

export type DecisionDecider = (typeof DECISION_DECIDERS)[number];
export type DecisionWireOption = (typeof DECISION_WIRE_OPTIONS)[number];

export interface DecisionDraft {
  decider: DecisionDecider;
  model?: string;
  baseUrl?: string;
  connectionId?: string;
  wire?: DecisionWireOption;
  timeoutMs?: number;
  minConfidence?: number;
  maxCandidates?: number;
  semanticFailover?: boolean;
  preserveDecisionOrder?: boolean;
  taskCacheMinutes?: number;
  contextAware?: boolean;
  phaseAware?: boolean;
  taskIntelligence?: TaskIntelligenceConfig;
  decisionMethod?: "choice" | "shadow" | "multi";
  includeModelCosts?: boolean;
  economyModel?: string;
  strategicModel?: string;
  modelRoles?: Record<string, DecisionAssignedRole>;
  confidenceFloor?: number;
  confidenceMargin?: number;
  decisionOnlyModels?: string[];
  descriptions?: Record<string, string>;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isDecisionRouterStrategy(strategy: unknown): boolean {
  return strategy === DECISION_ROUTER_STRATEGY;
}

/** Read `config.decision` into an editable draft, ignoring fields of the wrong type. */
export function readDecisionDraft(config: unknown): DecisionDraft {
  const raw = isRecord(config) && isRecord(config.decision) ? config.decision : {};
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const finite = (value: unknown) => {
    const n = typeof value === "number" ? value : Number.NaN;
    return Number.isFinite(n) ? n : undefined;
  };
  const decider = DECISION_DECIDERS.includes(raw.decider as DecisionDecider)
    ? (raw.decider as DecisionDecider)
    : "systemone";
  const wire = DECISION_WIRE_OPTIONS.includes(raw.wire as DecisionWireOption)
    ? (raw.wire as DecisionWireOption)
    : undefined;
  const intelligence = taskIntelligenceConfigSchema.safeParse(raw.taskIntelligence);
  const descriptions = isRecord(raw.descriptions)
    ? Object.fromEntries(
        Object.entries(raw.descriptions).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string"
        )
      )
    : undefined;
  return {
    decider,
    model: text(raw.model),
    baseUrl: text(raw.baseUrl),
    connectionId: text(raw.connectionId),
    wire,
    timeoutMs: finite(raw.timeoutMs),
    minConfidence: finite(raw.minConfidence),
    maxCandidates: finite(raw.maxCandidates),
    semanticFailover: typeof raw.semanticFailover === "boolean" ? raw.semanticFailover : undefined,
    preserveDecisionOrder:
      typeof raw.preserveDecisionOrder === "boolean" ? raw.preserveDecisionOrder : undefined,
    taskCacheMinutes: finite(raw.taskCacheMinutes),
    contextAware: typeof raw.contextAware === "boolean" ? raw.contextAware : undefined,
    phaseAware: typeof raw.phaseAware === "boolean" ? raw.phaseAware : undefined,
    taskIntelligence: intelligence.success ? intelligence.data : undefined,
    decisionMethod: raw.decisionMethod === "choice" || raw.decisionMethod === "shadow" || raw.decisionMethod === "multi" ? raw.decisionMethod : undefined,
    includeModelCosts: typeof raw.includeModelCosts === "boolean" ? raw.includeModelCosts : undefined,
    economyModel: text(raw.economyModel),
    strategicModel: text(raw.strategicModel),
    modelRoles: isRecord(raw.modelRoles) ? Object.fromEntries(
      Object.entries(raw.modelRoles).filter((entry): entry is [string, DecisionAssignedRole] =>
        ASSIGNED_ROLES.includes(entry[1] as DecisionAssignedRole))
    ) : undefined,
    confidenceFloor: finite(raw.confidenceFloor),
    confidenceMargin: finite(raw.confidenceMargin),
    decisionOnlyModels: Array.isArray(raw.decisionOnlyModels)
      ? raw.decisionOnlyModels.filter((id): id is string => typeof id === "string")
      : undefined,
    descriptions,
  };
}

/**
 * Merge a patch and drop blank values. Fields a decider does not use are dropped too
 * (`baseUrl`/`wire` outside `http`, `connectionId` for `combo-model`).
 */
export function patchDecisionDraft(
  draft: DecisionDraft,
  patch: Partial<DecisionDraft>
): DecisionDraft {
  const next: DecisionDraft = { ...draft, ...patch };
  const cleaned: DecisionDraft = { decider: next.decider };
  const keepText = (key: "model" | "baseUrl" | "connectionId" | "economyModel" | "strategicModel") => {
    const value = next[key];
    if (typeof value === "string" && value.trim()) cleaned[key] = value;
  };
  keepText("model");
  if (next.decider === "systemone" && next.decisionMethod) cleaned.decisionMethod = next.decisionMethod;
  if (next.decider === "systemone" && next.taskIntelligence) {
    const intelligence = taskIntelligenceConfigSchema.safeParse(next.taskIntelligence);
    if (intelligence.success) cleaned.taskIntelligence = intelligence.data;
  }
  keepText("economyModel");
  keepText("strategicModel");
  for (const key of ["confidenceFloor", "confidenceMargin"] as const) {
    if (typeof next[key] === "number" && Number.isFinite(next[key])) cleaned[key] = next[key];
  }
  if (next.decider === "http") {
    keepText("baseUrl");
    if (next.wire) cleaned.wire = next.wire;
  }
  if (next.decider !== "combo-model") keepText("connectionId");
  if (typeof next.timeoutMs === "number" && Number.isFinite(next.timeoutMs)) {
    cleaned.timeoutMs = next.timeoutMs;
  }
  if (typeof next.minConfidence === "number" && Number.isFinite(next.minConfidence)) {
    cleaned.minConfidence = next.minConfidence;
  }
  if (typeof next.maxCandidates === "number" && Number.isInteger(next.maxCandidates)) {
    cleaned.maxCandidates = next.maxCandidates;
  }
  for (const key of ["semanticFailover", "preserveDecisionOrder", "contextAware", "phaseAware", "includeModelCosts"] as const) {
    if (typeof next[key] === "boolean") cleaned[key] = next[key];
  }
  if (typeof next.taskCacheMinutes === "number" && Number.isFinite(next.taskCacheMinutes)) {
    cleaned.taskCacheMinutes = next.taskCacheMinutes;
  }
  const decisionOnlyModels = [...new Set((next.decisionOnlyModels ?? []).map((id) => id.trim()).filter(Boolean))];
  if (decisionOnlyModels.length) cleaned.decisionOnlyModels = decisionOnlyModels;
  const descriptions = Object.entries(next.descriptions ?? {}).filter(
    ([key, value]) => key.trim() && value.trim()
  );
  if (descriptions.length) cleaned.descriptions = Object.fromEntries(descriptions);
  const roles = Object.entries(next.modelRoles ?? {}).filter(([key, role]) =>
    key.trim() &&
    (next.decider === "systemone"
      ? ASSIGNED_ROLES.includes(role)
      : SPECIALIST_ROLES.includes(role as DecisionSpecialistRole) &&
        key !== next.economyModel && key !== next.strategicModel));
  if (roles.length) cleaned.modelRoles = Object.fromEntries(roles);
  return cleaned;
}

/** Keep historical non-security preferences until storage is actually full.
 * Qualified legacy keys are retained if their model is still configured. */
export function inactivePreferenceKey(
  keys: readonly string[],
  activeIds: readonly string[] | undefined
): string | undefined {
  if (!activeIds) return undefined;
  const active = new Set(activeIds);
  return keys.find(key => !active.has(key) &&
    !activeIds.some(id => key.endsWith("/" + id)));
}

function makePreferenceRoom<T>(
  preferences: Record<string, T>,
  id: string,
  activeIds: readonly string[] | undefined
): boolean {
  if (Object.hasOwn(preferences, id) ||
      Object.keys(preferences).length < MAX_DECISION_DESCRIPTIONS) return true;
  const inactive = inactivePreferenceKey(Object.keys(preferences), activeIds);
  if (!inactive) return false;
  delete preferences[inactive];
  return true;
}

/** Set (or, with blank text, remove) one description. */
export function setDecisionDescription(
  draft: DecisionDraft,
  key: string,
  text: string,
  activeIds?: readonly string[]
): DecisionDraft {
  const descriptions = { ...(draft.descriptions ?? {}) };
  if (text.trim()) {
    if (draft.decider === "systemone" && !makePreferenceRoom(descriptions, key, activeIds)) return draft;
    Object.defineProperty(descriptions, key, { value: text, enumerable: true, configurable: true, writable: true });
  }
  else delete descriptions[key];
  return patchDecisionDraft(draft, { descriptions });
}

/** Mark an exact decision-menu model id as requiring an accepted semantic decision. */
export function setDecisionOnlyModel(draft: DecisionDraft, id: string, enabled: boolean): DecisionDraft {
  const models = new Set(draft.decisionOnlyModels ?? []);
  if (enabled) models.add(id);
  else models.delete(id);
  return patchDecisionDraft(draft, { decisionOnlyModels: [...models] });
}

/** UI projection of existing model preferences; no new persisted fields. */
export const SPECIALIST_ROLES = ["advanced", "large-scale", "specialist", "research"] as const;
export type DecisionSpecialistRole = (typeof SPECIALIST_ROLES)[number];
export const ASSIGNED_ROLES = [...SPECIALIST_ROLES, "economy", "strategic", "both"] as const;
export type DecisionAssignedRole = (typeof ASSIGNED_ROLES)[number];
export type DecisionModelRole = "standard" | DecisionAssignedRole;

export function getDecisionModelRole(draft: DecisionDraft, id: string): DecisionModelRole {
  const assigned = draft.modelRoles && Object.hasOwn(draft.modelRoles, id) ? draft.modelRoles[id] : undefined;
  if (draft.decider === "systemone" && assigned) return assigned;
  const economy = draft.economyModel === id;
  const strategic = draft.strategicModel === id;
  return economy && strategic ? "both" : economy ? "economy" : strategic ? "strategic" : assigned ?? "standard";
}

/** Assigning a role moves that preference only. Economy must allow ordinary fallback. */
export function setDecisionModelRole(
  draft: DecisionDraft,
  id: string,
  role: DecisionModelRole,
  activeIds?: readonly string[]
): DecisionDraft {
  const economy = role === "economy" || role === "both";
  const strategic = role === "strategic" || role === "both";
  const modelRoles = { ...draft.modelRoles };
  if (draft.decider === "systemone") {
    if (role === "standard") delete modelRoles[id];
    else {
      if (!makePreferenceRoom(modelRoles, id, activeIds)) return draft;
      Object.defineProperty(modelRoles, id, { value: role, enumerable: true, configurable: true, writable: true });
    }
    return patchDecisionDraft(draft, {
      modelRoles,
      economyModel: draft.economyModel === id ? undefined : draft.economyModel,
      strategicModel: draft.strategicModel === id ? undefined : draft.strategicModel,
      decisionOnlyModels: economy
        ? (draft.decisionOnlyModels ?? []).filter((model) => model !== id)
        : draft.decisionOnlyModels,
    });
  }
  if (SPECIALIST_ROLES.includes(role as DecisionSpecialistRole)) {
    Object.defineProperty(modelRoles, id, { value: role, enumerable: true, configurable: true, writable: true });
  }
  else delete modelRoles[id];
  return patchDecisionDraft(draft, {
    modelRoles,
    economyModel: economy ? id : draft.economyModel === id ? undefined : draft.economyModel,
    strategicModel: strategic ? id : draft.strategicModel === id ? undefined : draft.strategicModel,
    decisionOnlyModels: economy
      ? (draft.decisionOnlyModels ?? []).filter((model) => model !== id)
      : draft.decisionOnlyModels,
  });
}

/** Plain model steps as `provider/model` strings; combo refs and wildcards are skipped. */
export function toDecisionPreviewModels(steps: unknown[]): string[] {
  return steps.flatMap((step) => {
    if (typeof step === "string") return step.trim() ? [step.trim()] : [];
    if (!isRecord(step)) return [];
    if (step.kind !== undefined && step.kind !== "model") return [];
    return typeof step.model === "string" && step.model.trim() ? [step.model.trim()] : [];
  });
}

/** Table rows: menu models first, then description keys outside the menu, then pending keys. */
export function decisionDescriptionRows(
  menu: string[],
  descriptions: Record<string, string> | undefined,
  pendingKeys: string[],
  includeOutsideMenu = true
): Array<{ key: string; inMenu: boolean }> {
  const rows = new Map<string, boolean>();
  for (const id of menu) rows.set(id, true);
  if (!includeOutsideMenu) return [...rows.keys()].map((key) => ({ key, inMenu: true }));
  for (const key of [...Object.keys(descriptions ?? {}), ...pendingKeys]) {
    if (!rows.has(key)) rows.set(key, false);
  }
  return [...rows.entries()].map(([key, inMenu]) => ({ key, inMenu }));
}


/** Native Jev always follows Steps; no separate provider selector. */
export function followsDecisionSteps(config: unknown): boolean {
  return isRecord(config) && config.routerStrategy === "decision" &&
    readDecisionDraft(config).decider === "systemone";
}


/** Minimal inventory projection for the authenticated preview endpoint.
 * No per-step prompt, account ID, or arbitrary metadata is needed. */
export type DecisionPreviewStep = string | { kind: "combo-ref"; comboName: string } |
  { kind: "model"; model: string; providerId?: string };

export function toDecisionPreviewSteps(steps: unknown[]): DecisionPreviewStep[] {
  const result: DecisionPreviewStep[] = [];
  for (const step of steps) {
    if (typeof step === "string" && step.trim()) {
      result.push(step.trim());
      continue;
    }
    if (!isRecord(step)) continue;
    if (step.kind === "combo-ref" && typeof step.comboName === "string" && step.comboName.trim()) {
      result.push({ kind: "combo-ref", comboName: step.comboName.trim() });
      continue;
    }
    if (step.kind !== undefined && step.kind !== "model") continue;
    if (typeof step.model !== "string" || !step.model.trim()) continue;
    const model = step.model.trim();
    const providerId = typeof step.providerId === "string" && step.providerId.trim()
      ? step.providerId.trim() : undefined;
    if (step.kind === "model" || providerId) {
      result.push({ kind: "model", model, ...(providerId ? { providerId } : {}) });
    } else result.push(model);
  }
  return result;
}
