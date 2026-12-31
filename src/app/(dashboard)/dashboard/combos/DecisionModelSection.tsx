"use client";

import { useEffect, useState } from "react";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Checkbox from "@/shared/components/Checkbox";
import Icon from "@/shared/components/Icon";
import Input from "@/shared/components/Input";
import NumberInput from "@/shared/components/NumberInput";
import Select from "@/shared/components/Select";
import Textarea from "@/shared/components/Textarea";
import {
  normalizeIntelligentRoutingConfig,
  type IntelligentRoutingWeights,
} from "@/lib/combos/intelligentRouting";
import {
  DECISION_DECIDERS,
  MAX_DECISION_DESCRIPTIONS,
  inactivePreferenceKey,
  MAX_DECISION_DESCRIPTION_CHARS,
  MAX_DECISION_DESCRIPTION_KEY_CHARS,
  MAX_DECISION_PROMPT_CHARS,
  decisionDescriptionRows,
  patchDecisionDraft,
  readDecisionDraft,
  setDecisionDescription,
  setDecisionOnlyModel,
  getDecisionModelRole,
  setDecisionModelRole,
  type DecisionModelRole,
  SPECIALIST_ROLES,
  type DecisionDecider,
  type DecisionDraft,
  type DecisionWireOption,
} from "@/lib/combos/decisionModelDraft";
import { MAX_DECISION_MENU_ITEMS } from "@omniroute/open-sse/services/decision/types.ts";
import TaskIntelligenceFields from "./TaskIntelligenceFields";
import type {
  DecisionPreviewResult,
  DecisionPreviewTest,
  DecisionSimulation,
} from "@/lib/combos/decisionPreview";

/** Translate `key` when the message exists; otherwise (or on ICU errors) return `fallback`. */
function getI18nOrFallback(t: any, key: string, fallback: string) {
  try {
    if (typeof t?.has === "function" && t.has(key)) return t(key);
  } catch {
    // A missing ICU value must not unmount the builder step; see BuilderIntelligentStep.
  }
  return fallback;
}

/** POST to `/api/combos/decision-preview`; rejects on any non-2xx status. */
async function postPreview(body: Record<string, unknown>, signal?: AbortSignal): Promise<DecisionPreviewResult> {
  const response = await fetch("/api/combos/decision-preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** Score rounded to three decimals for display; an en dash when absent. */
function formatScore(value: number | undefined): string {
  return value === undefined ? "–" : String(Number(value.toFixed(3)));
}

const DECIDER_FALLBACK_LABELS: Record<DecisionDecider, string> = {
  systemone: "TypeSafe System One",
  http: "Own decision URL",
  "combo-model": "One of this combo's models",
};

const MODEL_PLACEHOLDERS: Record<DecisionDecider, string> = {
  systemone: "jev-latest",
  http: "decision-model",
  "combo-model": "openai/gpt-6-luna",
};

function TestResult({ t, result }: { t: any; result: DecisionPreviewTest }) {
  if (result.status !== "selected" && result.status !== "fallback") {
    return (
      <p className="mt-2 text-xs text-warning">
        {result.status === "failed"
          ? getI18nOrFallback(t, "decisionTestFailed", "Decision request failed:")
          : getI18nOrFallback(t, "decisionTestSkipped", "Not called:")}{" "}
        {result.reason}
        {result.httpStatus ? ` (HTTP ${result.httpStatus})` : ""}
      </p>
    );
  }
  const probabilities = Object.entries(result.probabilities ?? {}).sort((a, b) => b[1] - a[1]);
  return (
    <div className="mt-2 rounded border border-border p-2 text-xs">
      <p className="text-text-main">
        {result.choice ? (
          <>
            → <span className="font-mono font-semibold">{result.choice}</span>
          </>
        ) : (
          <span className="font-semibold">
            {getI18nOrFallback(t, "decisionNotSelected", "No model accepted")}
          </span>
        )}
        <span className="text-text-muted">
          {"  "}
          {getI18nOrFallback(t, "decisionTestConfidence", "confidence")}{" "}
          {formatScore(result.confidence)} · {result.latencyMs} ms
          {result.backendModel ? ` · ${result.backendModel}` : ""}
        </span>
      </p>
      {result.usage && (
        <p className="mt-1 text-text-muted">
          {getI18nOrFallback(t, "decisionUsage", "Decider tokens")}: {result.usage.inputTokens} in ·{" "}
          {result.usage.outputTokens} out
        </p>
      )}
      {result.reason === "low_confidence" && (
        <p className="mt-1 text-warning">
          {getI18nOrFallback(
            t,
            "decisionTestLowConfidence",
            "Below minimum confidence; live routing would use Rules fallback."
          )}
        </p>
      )}
      {probabilities.length > 0 && (
        <ul className="mt-1 space-y-0.5 text-text-muted">
          {probabilities.map(([label, probability]) => (
            <li key={label} className="flex justify-between gap-3 font-mono">
              <span className="truncate">{label}</span>
              <span>{formatScore(probability)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
type UpdateDraft = (patch: Partial<DecisionDraft>) => void;

/** `baseUrl` and wire format: only for the `http` decider. */
function DecisionHttpFields({
  t,
  draft,
  update,
}: {
  t: any;
  draft: DecisionDraft;
  update: UpdateDraft;
}) {
  return (
    <>
      <Input
        label={getI18nOrFallback(t, "decisionBaseUrlLabel", "Base URL")}
        type="url"
        maxLength={500}
        value={draft.baseUrl ?? ""}
        placeholder="https://decider.example.com"
        onChange={(event) => update({ baseUrl: event.target.value })}
      />
      <Select
        native
        label={getI18nOrFallback(t, "decisionWireLabel", "Wire format")}
        value={draft.wire ?? "systemone"}
        onChange={(event) => update({ wire: event.target.value as DecisionWireOption })}
        options={[
          { value: "systemone", label: "System One (/v1/systemone)" },
          { value: "openai-chat", label: "OpenAI chat (/v1/chat/completions)" },
        ]}
      />
    </>
  );
}

/** Timeout and minimum confidence. */
function DecisionLimitFields({
  t,
  draft,
  update,
}: {
  t: any;
  draft: DecisionDraft;
  update: UpdateDraft;
}) {
  return (
    <>
      <NumberInput
        label={getI18nOrFallback(t, "decisionTimeoutLabel", "Timeout (ms)")}
        min={100}
        max={5000}
        step={100}
        value={draft.timeoutMs ?? null}
        placeholder="2000"
        onValueChange={(value) => update({ timeoutMs: value ?? undefined })}
      />
      {draft.decider !== "systemone" && (
        <NumberInput
          label={getI18nOrFallback(t, "decisionMinConfidenceLabel", "Minimum confidence")}
          min={0}
          max={1}
          step={0.05}
          value={draft.minConfidence ?? null}
          placeholder="0"
          onValueChange={(value) => update({ minConfidence: value ?? undefined })}
        />
      )}
    </>
  );
}

/** Opt-in decision policies; absent settings retain existing behavior. */
function DecisionPolicyFields({
  t,
  draft,
  update,
}: {
  t: Parameters<typeof getI18nOrFallback>[0];
  draft: DecisionDraft;
  update: UpdateDraft;
}) {
  return (
    <div className="space-y-3">
      <div className="grid gap-2 md:grid-cols-2">
        <Checkbox
          label={getI18nOrFallback(t, "decisionPreserveOrder", "Preserve decision order")}
          checked={draft.preserveDecisionOrder ?? false}
          onChange={(event) => update({ preserveDecisionOrder: event.target.checked })}
        />
        <Checkbox
          label={getI18nOrFallback(
            t,
            "decisionSemanticFailover",
            "Rank fallbacks by decision probabilities"
          )}
          checked={draft.semanticFailover ?? false}
          onChange={(event) => update({ semanticFailover: event.target.checked })}
        />
        <Checkbox
          label={getI18nOrFallback(
            t,
            "decisionContextAware",
            "Include context size and tool requirements"
          )}
          checked={draft.contextAware ?? false}
          onChange={(event) => update({ contextAware: event.target.checked })}
        />
        <Checkbox
          label={getI18nOrFallback(
            t,
            "decisionIncludeModelCosts",
            "Include catalog costs with custom descriptions"
          )}
          checked={draft.includeModelCosts ?? false}
          onChange={(event) => update({ includeModelCosts: event.target.checked })}
        />
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <NumberInput
          label={getI18nOrFallback(
            t,
            "decisionConfidenceFloor",
            "Adaptive confidence floor (optional)"
          )}
          min={0}
          max={1}
          step={0.01}
          value={draft.confidenceFloor ?? null}
          onValueChange={(value) => update({ confidenceFloor: value ?? undefined })}
        />
        <NumberInput
          label={getI18nOrFallback(
            t,
            "decisionConfidenceMargin",
            "Adaptive top-two probability margin (optional)"
          )}
          min={0.01}
          max={1}
          step={0.01}
          value={draft.confidenceMargin ?? null}
          onValueChange={(value) => update({ confidenceMargin: value ?? undefined })}
        />
      </div>
      <p className="text-xs text-text-muted">
        {getI18nOrFallback(
          t,
          "decisionAdaptiveHint",
          "Both adaptive fields must be set. Below the normal minimum, a decision requires the floor and a complete probability distribution with the chosen model ahead by the configured margin."
        )}
      </p>
      <NumberInput
        label={getI18nOrFallback(t, "decisionTaskCacheMinutes", "Task decision cache (minutes)")}
        min={0}
        max={60}
        step={1}
        value={draft.taskCacheMinutes ?? null}
        placeholder="15"
        onValueChange={(value) => update({ taskCacheMinutes: value ?? undefined })}
      />
      <p className="text-xs text-text-muted">
        {getI18nOrFallback(
          t,
          "decisionPolicyHint",
          "Preserve order skips competing soft session, evaluation and family preferences. Capability, account and budget gates still apply. Set cache to 0 to disable reuse. Context hints contain no tool output."
        )}
      </p>
    </div>
  );
}

/** Main decision engine settings; HTTP endpoints remain visible when required. */
function DecisionSettingsFields({
  t,
  draft,
  update,
}: {
  t: any;
  draft: DecisionDraft;
  update: UpdateDraft;
}) {
  return (
    <>
      <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-3">
        <Select
          native
          label={getI18nOrFallback(t, "decisionDeciderLabel", "Decider")}
          value={draft.decider}
          onChange={(event) => update({ decider: event.target.value as DecisionDecider })}
          options={DECISION_DECIDERS.map((decider) => ({
            value: decider,
            label: getI18nOrFallback(
              t,
              `decisionDecider_${decider.replace("-", "_")}`,
              DECIDER_FALLBACK_LABELS[decider]
            ),
          }))}
        />
        <Input
          label={getI18nOrFallback(t, "decisionModelLabel", "Decision model")}
          type="text"
          maxLength={200}
          value={draft.model ?? ""}
          placeholder={MODEL_PLACEHOLDERS[draft.decider]}
          onChange={(event) => update({ model: event.target.value })}
        />
        {draft.decider === "http" && <DecisionHttpFields t={t} draft={draft} update={update} />}
      </div>
    </>
  );
}

/** Credential and tuning settings are secondary to model roles. */
function DecisionConnectionFields({
  t,
  draft,
  update,
}: {
  t: any;
  draft: DecisionDraft;
  update: UpdateDraft;
}) {
  const comboModel = draft.decider === "combo-model";
  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {!comboModel && (
          <Input
            label={getI18nOrFallback(t, "decisionConnectionLabel", "Connection ID (optional)")}
            type="text"
            maxLength={200}
            value={draft.connectionId ?? ""}
            placeholder="OMNIROUTE_DECISION_API_KEY"
            onChange={(event) => update({ connectionId: event.target.value })}
          />
        )}
        <DecisionLimitFields t={t} draft={draft} update={update} />
      </div>
      <p className="mt-2 text-xs text-text-muted">
        {comboModel
          ? getI18nOrFallback(
              t,
              "decisionComboModelHint",
              "The decision runs in process on one of your provider models (provider/model). Combo names are refused."
            )
          : getI18nOrFallback(
              t,
              "decisionCredentialHint",
              "The key comes from the stored connection with this ID (within the API key's allowed connections) or from the OMNIROUTE_DECISION_API_KEY environment variable. No key is stored in the combo."
            )}
      </p>
    </>
  );
}

/** One description row: the model id (removable when outside the menu) and its text. */
function DescriptionRow({
  t,
  rowKey,
  inMenu,
  draft,
  placeholder,
  full,
  activeIds,
  onRemove,
  onChange,
}: {
  t: any;
  rowKey: string;
  inMenu: boolean;
  draft: DecisionDraft;
  placeholder: string;
  full: boolean;
  activeIds?: readonly string[];
  onRemove: (key: string) => void;
  onChange: (decision: DecisionDraft) => void;
}) {
  const removeLabel = getI18nOrFallback(t, "decisionRemoveDescription", "Remove");
  const role = getDecisionModelRole(draft, rowKey);
  const isEconomy = role === "economy" || role === "both";
  const decisionOnly = draft.decisionOnlyModels?.includes(rowKey) ?? false;
  return (
    <div className="grid grid-cols-1 md:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_minmax(0,10rem)] gap-2 rounded border border-border p-2">
      <div className="flex items-center gap-1 min-w-0">
        <span className="truncate font-mono text-xs text-text-main" title={rowKey}>
          {rowKey}
        </span>
        {!inMenu && (
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={() => onRemove(rowKey)}
            title={removeLabel}
            aria-label={removeLabel}
          >
            <Icon name="close" size={14} />
          </Button>
        )}
      </div>
      <Input
        type="text"
        maxLength={MAX_DECISION_DESCRIPTION_CHARS}
        aria-label={rowKey}
        value={draft.descriptions?.[rowKey] ?? ""}
        placeholder={placeholder}
        disabled={draft.descriptions?.[rowKey] === undefined && full}
        onChange={(event) => onChange(setDecisionDescription(draft, rowKey, event.target.value, activeIds))}
      />
      {(inMenu || role !== "standard") && (
        <Select
          native
          aria-label={`${rowKey}: ${getI18nOrFallback(t, "decisionRoleLabel", "Model role")}`}
          value={role}
          onChange={(event) =>
            onChange(setDecisionModelRole(draft, rowKey, event.target.value as DecisionModelRole, activeIds))
          }
          options={[
            { value: "standard", label: getI18nOrFallback(t, "decisionRoleStandard", "Standard") },
            {
              value: "economy",
              label: getI18nOrFallback(t, "decisionRoleEconomy", "Economy"),
              disabled: !inMenu && role !== "economy",
            },
            {
              value: "strategic",
              label: getI18nOrFallback(t, "decisionRoleStrategic", "Strategic"),
              disabled: !inMenu && role !== "strategic",
            },
            ...SPECIALIST_ROLES.map((value) => ({
              value,
              label: getI18nOrFallback(
                t,
                `decisionRole_${value}`,
                {
                  advanced: "Advanced",
                  "large-scale": "Large-scale",
                  specialist: "Specialist",
                  research: "Research",
                }[value]
              ),
              disabled: !inMenu && role !== value,
            })),
            ...(role === "both"
              ? [
                  {
                    value: "both",
                    label: getI18nOrFallback(t, "decisionRoleBoth", "Economy + strategic"),
                  },
                ]
              : []),
          ]}
        />
      )}
      {(inMenu || decisionOnly || role !== "standard") && (
        <div className="md:col-start-2 md:col-span-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <Checkbox
            label={getI18nOrFallback(
              t,
              "decisionOnlyModelLabel",
              "Decision only (no automatic fallback)"
            )}
            aria-label={`${rowKey}: ${getI18nOrFallback(t, "decisionOnlyModelLabel", "Decision only (no automatic fallback)")}`}
            checked={decisionOnly}
            disabled={isEconomy && !decisionOnly}
            onChange={(event) =>
              onChange(setDecisionOnlyModel(draft, rowKey, event.target.checked))
            }
          />
          {isEconomy && (
            <span className={`text-xs ${decisionOnly ? "text-warning" : "text-text-muted"}`}>
              {decisionOnly
                ? getI18nOrFallback(
                    t,
                    "decisionEconomyConflict",
                    "Uncheck decision only to enable economy fallback."
                  )
                : getI18nOrFallback(
                    t,
                    "decisionEconomyEligibleHint",
                    "Available for ordinary fallback."
                  )}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** Input + button that add a description row for a model id outside the menu. */
function AddDescriptionKey({
  t,
  value,
  onValue,
  onAdd,
}: {
  t: any;
  value: string;
  onValue: (value: string) => void;
  onAdd: () => void;
}) {
  return (
    <div className="flex gap-2">
      <Input
        type="text"
        maxLength={MAX_DECISION_DESCRIPTION_KEY_CHARS}
        value={value}
        placeholder={getI18nOrFallback(
          t,
          "decisionAddKeyPlaceholder",
          "Add model ID or provider/model"
        )}
        onChange={(event) => onValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            onAdd();
          }
        }}
        className="flex-1"
        mono
      />
      <Button size="sm" variant="outline" onClick={onAdd} disabled={!value.trim()}>
        {getI18nOrFallback(t, "decisionAddKey", "Add")}
      </Button>
    </div>
  );
}

/** Per-model descriptions; generated cost-rank text is the placeholder, only typed text is stored. */
function DecisionDescriptions({
  t,
  draft,
  preview,
  onChange,
}: {
  t: any;
  draft: DecisionDraft;
  preview: DecisionPreviewResult | null;
  onChange: (decision: DecisionDraft) => void;
}) {
  const [pendingKeys, setPendingKeys] = useState<string[]>([]);
  const [newKey, setNewKey] = useState("");
  const modelIds = draft.decider === "systemone" ? preview?.configuredModels ?? preview?.menu ?? [] : preview?.menu ?? [];
  const rows = decisionDescriptionRows(modelIds, draft.descriptions, [
    ...pendingKeys,
    ...(draft.decisionOnlyModels ?? []),
    ...(draft.economyModel ? [draft.economyModel] : []),
    ...(draft.strategicModel ? [draft.strategicModel] : []),
    ...Object.keys(draft.modelRoles ?? {}),
  ], draft.decider !== "systemone");
  const descriptionKeys = Object.keys(draft.descriptions ?? {});
  const descriptionCount = descriptionKeys.length;
  const activeIds = draft.decider === "systemone" ? preview?.configuredModels : undefined;
  const descriptionsFull = descriptionCount >= MAX_DECISION_DESCRIPTIONS &&
    !inactivePreferenceKey(descriptionKeys, activeIds);
  const addKey = () => {
    const key = newKey.trim();
    if (!key || rows.some((row) => row.key === key)) return;
    setPendingKeys((keys) => [...keys, key]);
    setNewKey("");
  };
  const removeKey = (key: string) => {
    setPendingKeys((keys) => keys.filter((entry) => entry !== key));
    onChange(
      setDecisionModelRole(
        setDecisionOnlyModel(setDecisionDescription(draft, key, ""), key, false),
        key,
        "standard"
      )
    );
  };

  return (
    <div className="mt-4">
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-xs font-semibold text-text-main">
          {getI18nOrFallback(t, "decisionDescriptionsLabel", "Model descriptions")}
        </p>
        <span className="text-xs text-text-muted">
          {descriptionCount}/{MAX_DECISION_DESCRIPTIONS}
        </span>
      </div>
      <p className="text-xs text-text-muted mt-1">
        {getI18nOrFallback(
          t,
          "decisionDescriptionsHint",
          "Tell the decider what each model is good at. Leave a row empty to use its generated description. Decision-only models require an accepted decision; ordinary failover cannot select them."
        )}
      </p>
      <p className="mt-1 text-xs text-text-muted">
        {getI18nOrFallback(
          t,
          "decisionRoleHint",
          "Choose Economy for routine work and Strategic for decisions. Advanced, Large-scale, Specialist and Research are reusable role hints. Economy enables ordinary fallback; Decision only remains independent."
        )}
      </p>
      <div className="mt-2 flex flex-col gap-2">
        {rows.map(({ key, inMenu }) => (
          <DescriptionRow
            key={key}
            t={t}
            rowKey={key}
            inMenu={inMenu}
            draft={draft}
            placeholder={preview?.generated[key] ?? `Model ${key}`}
            full={descriptionsFull}
            activeIds={activeIds}
            onRemove={removeKey}
            onChange={onChange}
          />
        ))}
        {draft.decider !== "systemone" && (
          <details>
            <summary className="cursor-pointer text-xs text-text-muted">
              {getI18nOrFallback(t, "decisionAddCustomDescription", "Add custom model description")}
            </summary>
            <div className="mt-2">
              <AddDescriptionKey t={t} value={newKey} onValue={setNewKey} onAdd={addKey} />
            </div>
          </details>
        )}
      </div>
      <p className="mt-2 text-xs text-warning">
        {getI18nOrFallback(
          t,
          "decisionPrivacyNote",
          "Fresh decisions send the latest human instruction (up to 8000 characters) and these descriptions to the decider. Do not put internal names or secrets in descriptions."
        )}
      </p>
    </div>
  );
}

function SimulationResult({
  t,
  simulation,
}: {
  t: Parameters<typeof getI18nOrFallback>[0];
  simulation: DecisionSimulation;
}) {
  return (
    <div className="mt-3 rounded border border-border p-3 text-xs">
      <p className="font-semibold text-text-main">
        {getI18nOrFallback(t, "decisionSimCandidates", "Simulated candidates")}
      </p>
      {simulation.taskPhase && (
        <p className="text-text-muted">Task phase: {simulation.taskPhase}</p>
      )}
      <ul className="mt-2 space-y-1">
        {simulation.candidates.map((candidate, index) => (
          <li
            key={`${candidate.modelStr}-${index}`}
            className="flex flex-wrap justify-between gap-2"
          >
            <span className="font-mono break-all">{candidate.modelStr}</span>
            <span className={candidate.excluded.length || candidate.contextAdvisory === "may_require_compaction" ? "text-warning" : "text-text-muted"}>
              {candidate.excluded.length
                ? candidate.excluded.join(", ")
                : getI18nOrFallback(t, "decisionSimEligible", "Eligible (static)")}
              {candidate.contextLimit !== null
                ? ` · ${candidate.contextLimit.toLocaleString()} context`
                : ""}
              {candidate.contextAdvisory === "may_require_compaction"
                ? ` · ${getI18nOrFallback(t, "decisionSimContextAdvisory", "Estimated context overflow (advisory)")}`
                : ""}
              {candidate.decisionOnly ? " · Decision only" : ""}
              {candidate.pricingSource === "unknown"
                ? ` · ${getI18nOrFallback(t, "decisionPriceUnknown", "catalog price unknown")}`
                : ` · ~$${candidate.estimatedCost.toFixed(4)}`}
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-text-muted">
        {getI18nOrFallback(
          t,
          "decisionSimOrder",
          "Admissible model order (live Rules may reorder):"
        )}
      </p>
      <p className="break-words font-mono">{simulation.fallbackOrder.join(" → ") || "—"}</p>
    </div>
  );
}

/** One-off live test with the unsaved settings, through the preview route. */
type PreviewRoot = { name: string; steps: import("@/lib/combos/decisionModelDraft").DecisionPreviewStep[] };

function DecisionTestPanel({
  t,
  draft,
  stepModels,
  previewRoot,
  policy,
}: {
  t: any;
  draft: DecisionDraft;
  stepModels: string[];
  previewRoot?: PreviewRoot;
  policy?: { modePack?: string; weights: IntelligentRoutingWeights };
}) {
  const [prompt, setPrompt] = useState("");
  const [simulate, setSimulate] = useState(false);
  const [tokens, setTokens] = useState<number | null>(80_000);
  const [tools, setTools] = useState(true);
  const [budget, setBudget] = useState<number | null>(null);
  const [simulation, setSimulation] = useState<DecisionSimulation | null>(null);
  const [testedMenu, setTestedMenu] = useState<string[] | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<DecisionPreviewTest | null>(null);
  const [testError, setTestError] = useState(false);
  const runTest = async () => {
    setTesting(true);
    setTestError(false);
    setTestResult(null);
    setSimulation(null);
    setTestedMenu(null);
    try {
      const result = await postPreview({
        models: previewRoot ? [] : stepModels,
        ...(previewRoot ? { root: previewRoot } : {}),
        decision: draft,
        prompt,
        ...policy,
        ...(simulate
          ? {
              scenario: {
                estimatedInputTokens: tokens,
                requiresTools: tools,
                ...(budget !== null ? { budgetCap: budget } : {}),
              },
            }
          : {}),
      });
      setSimulation(result.simulation ?? null);
      setTestedMenu(result.menu);
      setTestResult(result.test ?? null);
    } catch {
      setTestError(true);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="mt-4">
      <p className="text-xs text-text-muted mt-1">
        {getI18nOrFallback(
          t,
          "decisionTestHint",
          "Sends the prompt and the current (unsaved) settings to the decider once. This is a real, possibly billed request."
        )}
      </p>
      <div className="mt-3 space-y-2">
        <Checkbox
          label={getI18nOrFallback(t, "decisionSimulate", "Simulate request requirements")}
          checked={simulate}
          onChange={(event) => setSimulate(event.target.checked)}
        />
        {simulate && (
          <div className="grid gap-2 md:grid-cols-2">
            <NumberInput
              label={getI18nOrFallback(t, "decisionSimTokens", "Estimated input tokens")}
              min={1}
              max={10000000}
              value={tokens}
              onValueChange={setTokens}
            />
            <NumberInput
              label={getI18nOrFallback(
                t,
                "decisionSimBudget",
                "Estimated budget cap (USD, optional)"
              )}
              min={0.000001}
              max={10000}
              step={0.01}
              value={budget}
              onValueChange={setBudget}
            />
            <Checkbox
              label={getI18nOrFallback(t, "decisionSimTools", "Requires tool calling")}
              checked={tools}
              onChange={(event) => setTools(event.target.checked)}
            />
            <p className="text-xs text-text-muted">
              {getI18nOrFallback(
                t,
                "decisionSimHint",
                "Dry run: static context, tools and estimated budget checks. Live accounts, quotas and transport gates are not evaluated. Only the decider may be called."
              )}
            </p>
          </div>
        )}
      </div>
      <div className="mt-2 flex flex-col md:flex-row gap-2">
        <Textarea
          rows={2}
          maxLength={MAX_DECISION_PROMPT_CHARS}
          value={prompt}
          placeholder={getI18nOrFallback(t, "decisionTestPlaceholder", "Example prompt")}
          onChange={(event) => setPrompt(event.target.value)}
          className="flex-1"
        />
        <Button
          size="sm"
          onClick={runTest}
          loading={testing}
          disabled={
            testing ||
            !prompt.trim() ||
            (simulate &&
              (!tokens ||
                !Number.isInteger(tokens) ||
                tokens > 10000000 ||
                (budget !== null && (budget <= 0 || budget > 10000))))
          }
        >
          {getI18nOrFallback(t, "decisionTestButton", "Test")}
        </Button>
      </div>
      {testError && (
        <p className="mt-2 text-xs text-error">
          {getI18nOrFallback(t, "decisionTestError", "The preview request failed.")}
        </p>
      )}
      {testedMenu && (
        <p className="mt-2 break-words text-xs text-text-muted">
          {getI18nOrFallback(t, "decisionTestMenu", "Decision candidates")}: {testedMenu.length}
          {testedMenu.length > 0 && ` — ${testedMenu.join(", ")}`}
        </p>
      )}
      {testResult && <TestResult t={t} result={testResult} />}
      {simulation && <SimulationResult t={t} simulation={simulation} />}
    </div>
  );
}

/** Generated menu texts (cost rank), fetched after a short debounce and never stored. */
function useDecisionPreview(stepModels: string[], previewRoot?: PreviewRoot): DecisionPreviewResult | null {
  const [preview, setPreview] = useState<{ key: string; result: DecisionPreviewResult } | null>(null);
  const empty = previewRoot ? previewRoot.steps.length === 0 : stepModels.length === 0;
  const modelsKey = empty ? "" : JSON.stringify(previewRoot
    ? { models: [], root: previewRoot } : { models: [...new Set(stepModels)] });
  useEffect(() => {
    if (!modelsKey) return;
    const controller = new AbortController();
    let cancelled = false;
    const timer = setTimeout(() => {
      postPreview(JSON.parse(modelsKey), controller.signal)
        .then((result) => {
          if (!cancelled) setPreview({ key: modelsKey, result });
        })
        .catch(() => {
          if (!cancelled) setPreview(null);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [modelsKey]);
  if (empty) return { configuredModels: [], menu: [], generated: {} };
  return preview?.key === modelsKey ? preview.result : null;
}

/**
 * Combo-builder section for the `decision` router: decider, endpoint, model, connection,
 * limits, per-model descriptions and a one-off live test. Stored as `config.decision`.
 */
export default function DecisionModelSection({
  t,
  config,
  stepModels,
  previewRoot,
  inventoryProviders = [],
  onChange,
}: {
  t: any;
  config: Record<string, unknown>;
  /** Plain `provider/model` step strings of the combo being edited. */
  stepModels: string[];
  previewRoot?: PreviewRoot;
  inventoryProviders?: Parameters<typeof TaskIntelligenceFields>[0]["inventoryProviders"];
  onChange: (decision: DecisionDraft) => void;
}) {
  const draft = readDecisionDraft(config);
  const routing = normalizeIntelligentRoutingConfig(config);
  // Pass the saved pack name (not the UI default) so the preview resolves the
  // same weights as parseAutoConfig for combos without an explicit modePack.
  const savedModePack =
    typeof config.modePack === "string" && config.modePack.trim() ? config.modePack : undefined;
  const preview = useDecisionPreview(stepModels, previewRoot);
  const update: UpdateDraft = (patch) => onChange(patchDecisionDraft(draft, patch));

  return (
    <Card.Section>
      <div>
        <p className="text-xs font-semibold text-text-main">
          {getI18nOrFallback(t, "decisionRouterTitle", "Decision router")}
        </p>
        <p className="text-xs text-text-muted mt-1">
          {getI18nOrFallback(
            t,
            "decisionRouterHint",
            "A decider picks one model per request from this combo's models; Rules then picks the account. Requires the COMBO_DECISION_ROUTER_ENABLED feature flag: while it is off, or on any failure, the combo routes with Rules."
          )}
        </p>
      </div>
      <DecisionSettingsFields t={t} draft={draft} update={update} />
      {draft.decider === "systemone" && <TaskIntelligenceFields t={t} draft={draft} update={update} inventoryProviders={inventoryProviders} />}
      {draft.decider === "systemone" && (
        <p className="mt-2 text-xs text-text-muted">
          {getI18nOrFallback(t, "decisionNativeSimpleHint", "Jev chooses an eligible model for each request. Confidence is shown for diagnostics; context, phase and known prices are included automatically. Rules handles unavailable or invalid decisions.")}
        </p>
      )}
      <div className="mt-3">
        {draft.decider !== "systemone" && (
          <Checkbox
            label={getI18nOrFallback(
              t,
              "decisionPhaseAware",
              "Reevaluate on agentic task phase changes"
            )}
            checked={draft.phaseAware ?? false}
            onChange={(event) => update({ phaseAware: event.target.checked })}
          />
        )}
        {preview && (
          <p className="mt-1 text-xs text-text-muted">
            {getI18nOrFallback(t, "decisionCandidateConfigured", "Models in configured preview")}:{" "}
            {preview.configuredModels?.length ?? preview.menu.length}
            {" · "}
            {getI18nOrFallback(
              t,
              "decisionCandidatePreviewLimit",
              "Maximum in decision preview"
            )}: {Math.min(preview.menu.length, draft.maxCandidates ?? MAX_DECISION_MENU_ITEMS)}
          </p>
        )}
      </div>
      <DecisionDescriptions t={t} draft={draft} preview={preview} onChange={onChange} />
      <details className="mt-4 rounded border border-border p-3">
        <summary className="cursor-pointer text-sm font-medium text-text-main">
          {getI18nOrFallback(t, "decisionAdvancedSettings", "Advanced settings")}
        </summary>
        <div className="mt-3 space-y-3">
          <DecisionConnectionFields t={t} draft={draft} update={update} />
          <div>
            <Select
              native
              label={getI18nOrFallback(
                t,
                "decisionCandidateLimit",
                "Decision candidate limit (models)"
              )}
              value={draft.maxCandidates === undefined ? "auto" : String(draft.maxCandidates)}
              onChange={(event) =>
                update({
                  maxCandidates:
                    event.target.value === "auto" ? undefined : Number(event.target.value),
                })
              }
              options={[
                {
                  value: "auto",
                  label: getI18nOrFallback(t, "decisionCandidateAutomatic", "Automatic (up to 50)"),
                },
                ...Array.from({ length: MAX_DECISION_MENU_ITEMS - 1 }, (_, index) => ({
                  value: String(index + 2),
                  label: String(index + 2),
                })),
              ]}
            />
            <p className="mt-1 text-xs text-text-muted">
              {getI18nOrFallback(
                t,
                "decisionCandidateLimitHint",
                "Maximum unique model IDs after eligibility checks. Other ordinary models can still be used for fallback."
              )}
            </p>
          </div>
          {draft.decider !== "systemone" && (
            <DecisionPolicyFields t={t} draft={draft} update={update} />
          )}
        </div>
      </details>
      <details className="mt-3 rounded border border-border p-3">
        <summary className="cursor-pointer text-sm font-medium text-text-main">
          {getI18nOrFallback(t, "decisionTestTitle", "Test decision")}
        </summary>
        <DecisionTestPanel
          t={t}
          draft={draft}
          stepModels={stepModels}
          previewRoot={previewRoot}
          policy={{
            ...(savedModePack ? { modePack: savedModePack } : {}),
            weights: routing.weights,
          }}
        />
      </details>
    </Card.Section>
  );
}
