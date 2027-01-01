"use client";

import { useEffect, useId, useState } from "react";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Icon from "@/shared/components/Icon";
import Input from "@/shared/components/Input";
import NumberInput from "@/shared/components/NumberInput";
import Select from "@/shared/components/Select";
import Textarea from "@/shared/components/Textarea";
import {
  DECISION_DECIDERS,
  MAX_DECISION_DESCRIPTIONS,
  MAX_DECISION_DESCRIPTION_CHARS,
  MAX_DECISION_DESCRIPTION_KEY_CHARS,
  MAX_DECISION_PROMPT_CHARS,
  decisionDescriptionRows,
  patchDecisionDraft,
  readDecisionDraft,
  setDecisionDescription,
  setDecisionModelRole,
  setDecisionOnlyModel,
  removeDecisionModelMetadata,
  type DecisionDecider,
  type DecisionDraft,
  type DecisionWireOption,
} from "@/lib/combos/decisionModelDraft";
import { DECISION_MODEL_ROLES, DECISION_ROLE_LABELS, type DecisionModelRole } from "@omniroute/open-sse/services/decision/modelRoles.ts";
import type { DecisionPreviewResult, DecisionPreviewTest } from "@/lib/combos/decisionPreview";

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
async function postPreview(body: Record<string, unknown>): Promise<DecisionPreviewResult> {
  const response = await fetch("/api/combos/decision-preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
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
  if (result.status !== "selected") {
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
        → <span className="font-mono font-semibold">{result.choice}</span>
        <span className="text-text-muted">
          {"  "}
          {getI18nOrFallback(t, "decisionTestConfidence", "confidence")}{" "}
          {formatScore(result.confidence)} · {result.latencyMs} ms
          {result.backendModel ? ` · ${result.backendModel}` : ""}
        </span>
      </p>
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
      {draft.decider !== "systemone" && <NumberInput
        label={getI18nOrFallback(t, "decisionMinConfidenceLabel", "Minimum confidence")}
        min={0}
        max={1}
        step={0.05}
        value={draft.minConfidence ?? null}
        placeholder="0"
        onValueChange={(value) => update({ minConfidence: value ?? undefined })}
      />}
    </>
  );
}

/** Decider, model, endpoint, connection and limits, plus the credential hint. */
function DecisionSettingsFields({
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

type ProfileRow = { key: string; inMenu: boolean };
type ProfileGroup = "reserved" | "working" | "economic" | "outside";

function profileGroup(row: ProfileRow, draft: DecisionDraft): ProfileGroup {
  if (!row.inMenu) return "outside";
  if (draft.decisionOnlyModels?.includes(row.key)) return "reserved";
  return draft.modelRoles?.[row.key] === "economy" ? "economic" : "working";
}

const ROLE_OPTIONS = DECISION_MODEL_ROLES.map((role) => ({
  value: role,
  label: DECISION_ROLE_LABELS[role],
}));

type DescriptionRowProps = {
  t: any;
  rowKey: string;
  inMenu: boolean;
  draft: DecisionDraft;
  placeholder: string;
  full: boolean;
  onRemove: (key: string) => void;
  onChange: (decision: DecisionDraft) => void;
};

/** Keep legacy deciders' editable descriptions and manual keys unchanged. */
function DescriptionRow({ t, rowKey, inMenu, draft, placeholder, full, onRemove, onChange }: DescriptionRowProps) {
  const removeLabel = getI18nOrFallback(t, "decisionRemoveDescription", "Remove");
  return (
    <div className="grid grid-cols-1 md:grid-cols-[minmax(0,14rem)_1fr] gap-2">
      <div className="flex items-center gap-1 min-w-0">
        <span className="truncate font-mono text-xs text-text-main" title={rowKey}>{rowKey}</span>
        {!inMenu && (
          <Button size="icon-sm" variant="ghost" onClick={() => onRemove(rowKey)} title={removeLabel} aria-label={removeLabel}>
            <Icon name="close" size={14} />
          </Button>
        )}
      </div>
      <Input type="text" maxLength={MAX_DECISION_DESCRIPTION_CHARS} aria-label={rowKey}
        value={draft.descriptions?.[rowKey] ?? ""} placeholder={placeholder}
        disabled={draft.descriptions?.[rowKey] === undefined && full}
        onChange={(event) => onChange(setDecisionDescription(draft, rowKey, event.target.value))}
      />
    </div>
  );
}

/** Native JEV: compact profile with an optional description editor. */
function ModelProfileRow({
  t, rowKey, inMenu, draft, placeholder, full, onRemove, onChange, expanded, onExpand,
}: DescriptionRowProps & { expanded: boolean; onExpand: () => void }) {
  const editorId = useId();
  const description = draft.descriptions?.[rowKey] ?? "";
  const reserved = draft.decisionOnlyModels?.includes(rowKey) ?? false;
  const role = draft.modelRoles?.[rowKey] ?? "standard";
  const editLabel = getI18nOrFallback(t, "decisionProfileEdit", "Edit description");
  const doneLabel = getI18nOrFallback(t, "decisionProfileDone", "Done");
  const decisionOnlyLabel = getI18nOrFallback(t, "decisionOnlyLabel", "Decision only");
  const normalLabel = getI18nOrFallback(t, "decisionProfileNormal", "Normal");
  const removeLabel = getI18nOrFallback(t, "decisionRemoveDescription", "Remove");

  return (
    <div className="px-3 py-2.5">
      <div className="grid grid-cols-1 items-center gap-2 md:grid-cols-[minmax(0,1fr)_minmax(8rem,10rem)_minmax(8rem,9rem)_auto]">
        <div className="min-w-0">
          <p className="break-all font-mono text-xs font-semibold text-text-main">{rowKey}</p>
          <p className="mt-0.5 truncate text-xs text-text-muted" title={description || placeholder}>
            {description || placeholder}
          </p>
        </div>
        {inMenu ? (
          <>
            <Select
              native
              nativeSize="xs"
              aria-label={`Role for ${rowKey}`}
              value={role}
              disabled={!draft.modelRoles?.[rowKey] && Object.keys(draft.modelRoles ?? {}).length >= MAX_DECISION_DESCRIPTIONS}
              options={ROLE_OPTIONS}
              onChange={(event) => onChange(setDecisionModelRole(draft, rowKey, event.target.value as DecisionModelRole))}
            />
            <label className="inline-flex min-w-0 cursor-pointer items-center gap-2 text-xs text-text-main">
              <input
                type="checkbox"
                role="switch"
                className="peer sr-only"
                aria-label={`${decisionOnlyLabel}: ${rowKey}`}
                checked={reserved}
                disabled={!reserved && (draft.decisionOnlyModels?.length ?? 0) >= MAX_DECISION_DESCRIPTIONS}
                onChange={(event) => onChange(setDecisionOnlyModel(draft, rowKey, event.target.checked))}
              />
              <span aria-hidden="true" className="relative h-5 w-9 shrink-0 rounded-full border border-border bg-border transition-colors peer-checked:bg-text-main peer-focus-visible:ring-2 peer-focus-visible:ring-offset-2 peer-disabled:opacity-50">
                <span className={`absolute left-0 top-0.5 h-3.5 w-3.5 rounded-full transition-transform ${reserved ? "translate-x-[18px] bg-border" : "translate-x-0.5 bg-text-muted"}`} />
              </span>
              <span className={reserved ? "font-medium" : "text-text-muted"}>{reserved ? decisionOnlyLabel : normalLabel}</span>
            </label>
            <Button type="button" size="2xs" variant="ghost" className="justify-self-start md:justify-self-end"
              aria-label={`${editLabel}: ${rowKey}`} aria-expanded={expanded} aria-controls={expanded ? editorId : undefined}
              onClick={onExpand}>
              {expanded ? doneLabel : editLabel}
            </Button>
          </>
        ) : (
          <div className="flex items-center justify-between gap-2 md:col-span-3">
            <span className="text-xs text-text-muted">{getI18nOrFallback(t, "decisionProfileOutsideHint", "Saved profile; not in the current preview.")}</span>
            <Button type="button" size="2xs" variant="ghost" aria-label={`${removeLabel}: ${rowKey}`} onClick={() => onRemove(rowKey)}>
              {removeLabel}
            </Button>
          </div>
        )}
      </div>
      {inMenu && expanded && (
        <div id={editorId} className="mt-2 border-t border-border pt-2">
          <Input
            label={getI18nOrFallback(t, "decisionProfileDescription", "Task description")}
            size="sm" type="text" maxLength={MAX_DECISION_DESCRIPTION_CHARS}
            aria-label={rowKey} value={description} placeholder={placeholder}
            disabled={draft.descriptions?.[rowKey] === undefined && full}
            onChange={(event) => onChange(setDecisionDescription(draft, rowKey, event.target.value))}
          />
          <p className="mt-1 text-xs text-text-muted">{getI18nOrFallback(t, "decisionProfileGeneratedHint", "Leave blank to use the generated description.")}</p>
        </div>
      )}
    </div>
  );
}

function ModelRoutingProfiles({
  t, rows, draft, preview, full, onRemove, onChange,
}: {
  t: any;
  rows: ProfileRow[];
  draft: DecisionDraft;
  preview: DecisionPreviewResult;
  full: boolean;
  onRemove: (key: string) => void;
  onChange: (decision: DecisionDraft) => void;
}) {
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const groups: Record<ProfileGroup, ProfileRow[]> = { reserved: [], working: [], economic: [], outside: [] };
  for (const row of rows) groups[profileGroup(row, draft)].push(row);
  const sections: { id: ProfileGroup; title: string; hint: string }[] = [
    { id: "reserved", title: getI18nOrFallback(t, "decisionProfileReserved", "Decision only"), hint: getI18nOrFallback(t, "decisionProfileReservedHint", "Requires an explicit JEV choice. Not an ordinary fallback.") },
    { id: "working", title: getI18nOrFallback(t, "decisionProfileWorking", "Working models"), hint: getI18nOrFallback(t, "decisionProfileWorkingHint", "Available for decisions and ordinary fallback.") },
    { id: "economic", title: getI18nOrFallback(t, "decisionProfileEconomic", "Economic models"), hint: getI18nOrFallback(t, "decisionProfileEconomicHint", "Economy role; available for decisions and ordinary fallback.") },
    { id: "outside", title: getI18nOrFallback(t, "decisionProfileOutside", "Outside current preview"), hint: getI18nOrFallback(t, "decisionProfileOutsideGroupHint", "Saved metadata is retained. Remove only if no longer needed.") },
  ];
  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-muted">
        <span><strong className="text-text-main">{preview.menu.length}</strong> {getI18nOrFallback(t, "decisionProfileModels", "models")}</span>
        <span><strong className="text-text-main">{groups.reserved.length}</strong> {getI18nOrFallback(t, "decisionProfileReserved", "Decision only")}</span>
        <span><strong className="text-text-main">{groups.economic.length}</strong> {getI18nOrFallback(t, "decisionProfileEconomic", "Economic models")}</span>
      </div>
      {preview.menu.length === 0 && (
        <p className="rounded-md border border-border p-3 text-xs text-text-muted">{getI18nOrFallback(t, "decisionProfileEmpty", "Add model Steps to configure routing profiles. Nested and wildcard models may not appear in this preview.")}</p>
      )}
      {sections.map(({ id, title, hint }) => groups[id].length > 0 && (
        <section key={id} aria-label={title} className="overflow-hidden rounded-lg border border-border">
          <div className="border-b border-border px-3 py-2">
            <h4 className="flex items-center gap-2 text-xs font-semibold text-text-main">{title}<span className="font-normal text-text-muted">{groups[id].length}</span></h4>
            <p className="mt-0.5 text-xs text-text-muted">{hint}</p>
          </div>
          <div className="divide-y divide-border">
            {groups[id].map(({ key, inMenu }) => (
              <ModelProfileRow key={key} t={t} rowKey={key} inMenu={inMenu} draft={draft}
                placeholder={preview.generated[key] ?? `Model ${key}`} full={full}
                onRemove={onRemove} onChange={onChange}
                expanded={expandedKey === key} onExpand={() => setExpandedKey((current) => current === key ? null : key)}
              />
            ))}
          </div>
        </section>
      ))}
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
  previewFailed,
  onChange,
}: {
  t: any;
  draft: DecisionDraft;
  preview: DecisionPreviewResult | null;
  previewFailed: boolean;
  onChange: (decision: DecisionDraft) => void;
}) {
  const [pendingKeys, setPendingKeys] = useState<string[]>([]);
  const [newKey, setNewKey] = useState("");
  const savedModelKeys = [...Object.keys(draft.modelRoles ?? {}), ...(draft.decisionOnlyModels ?? [])];
  const rows = draft.decider === "systemone"
    ? preview ? decisionDescriptionRows(preview.menu, draft.descriptions, savedModelKeys) : []
    : decisionDescriptionRows(preview?.menu ?? [], draft.descriptions, pendingKeys);
  const descriptionCount = Object.keys(draft.descriptions ?? {}).length;
  const native = draft.decider === "systemone";
  const addKey = () => {
    const key = newKey.trim();
    if (!key || rows.some((row) => row.key === key)) return;
    setPendingKeys((keys) => [...keys, key]);
    setNewKey("");
  };
  const removeKey = (key: string) => {
    setPendingKeys((keys) => keys.filter((entry) => entry !== key));
    onChange(draft.decider === "systemone" ? removeDecisionModelMetadata(draft, key) : setDecisionDescription(draft, key, ""));
  };

  return (
    <div className="mt-4">
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-xs font-semibold text-text-main">
          {native ? getI18nOrFallback(t, "decisionProfileTitle", "Model routing profiles") : getI18nOrFallback(t, "decisionDescriptionsLabel", "Model descriptions")}
        </p>
        <span className="text-xs text-text-muted">
          {descriptionCount}/{MAX_DECISION_DESCRIPTIONS} {native && getI18nOrFallback(t, "decisionProfileDescriptions", "custom descriptions")}
        </span>
      </div>
      <p className="text-xs text-text-muted mt-1">
        {native ? getI18nOrFallback(t, "decisionProfileHint", "Models are grouped automatically by their role and Decision only policy. Edit a description only when needed.") : getI18nOrFallback(
          t,
          "decisionDescriptionsHint",
          "Tell the decider what each model is good at. Leave a row empty to send the generated text shown as placeholder."
        )}
      </p>
      {native ? preview ? (
        <ModelRoutingProfiles t={t} rows={rows} draft={draft} preview={preview}
          full={descriptionCount >= MAX_DECISION_DESCRIPTIONS} onRemove={removeKey} onChange={onChange} />
      ) : (
        <p role="status" className="mt-3 rounded-md border border-border p-3 text-xs text-text-muted">
          {previewFailed ? getI18nOrFallback(t, "decisionProfilePreviewError", "Could not load the model preview. Saved profiles are unchanged.") : getI18nOrFallback(t, "decisionProfileLoading", "Loading models from Steps…")}
        </p>
      ) : <div className="mt-2 flex flex-col gap-2">
        {rows.map(({ key, inMenu }) => (
          <DescriptionRow
            key={key}
            t={t}
            rowKey={key}
            inMenu={inMenu}
            draft={draft}
            placeholder={preview?.generated[key] ?? `Model ${key}`}
            full={descriptionCount >= MAX_DECISION_DESCRIPTIONS}
            onRemove={removeKey}
            onChange={onChange}
          />
        ))}
        <AddDescriptionKey t={t} value={newKey} onValue={setNewKey} onAdd={addKey} />
      </div>}
      <p className="mt-2 text-xs text-warning">
        {getI18nOrFallback(
          t,
          "decisionPrivacyNote",
          "Each routed request sends its last user message (up to 8000 characters) and these descriptions to the decider. System One also receives bounded agent activity counts, never tool arguments or results. Do not put internal names or secrets in descriptions."
        )}
      </p>
    </div>
  );
}

/** One-off live test with the unsaved settings, through the preview route. */
function DecisionTestPanel({
  t,
  draft,
  stepModels,
}: {
  t: any;
  draft: DecisionDraft;
  stepModels: string[];
}) {
  const [prompt, setPrompt] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<DecisionPreviewTest | null>(null);
  const [testError, setTestError] = useState(false);
  const runTest = async () => {
    setTesting(true);
    setTestError(false);
    setTestResult(null);
    try {
      const result = await postPreview({ models: stepModels, decision: draft, prompt });
      setTestResult(result.test ?? null);
    } catch {
      setTestError(true);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="mt-4">
      <p className="text-xs font-semibold text-text-main">
        {getI18nOrFallback(t, "decisionTestTitle", "Test decision")}
      </p>
      <p className="text-xs text-text-muted mt-1">
        {getI18nOrFallback(
          t,
          "decisionTestHint",
          "Sends the prompt and the current (unsaved) settings to the decider once. This is a real, possibly billed request."
        )}
      </p>
      <div className="mt-2 flex flex-col md:flex-row gap-2">
        <Textarea
          rows={2}
          maxLength={MAX_DECISION_PROMPT_CHARS}
          value={prompt}
          placeholder={getI18nOrFallback(t, "decisionTestPlaceholder", "Example prompt")}
          onChange={(event) => setPrompt(event.target.value)}
          className="flex-1"
        />
        <Button size="sm" onClick={runTest} loading={testing} disabled={testing || !prompt.trim()}>
          {getI18nOrFallback(t, "decisionTestButton", "Test")}
        </Button>
      </div>
      {testError && (
        <p className="mt-2 text-xs text-error">
          {getI18nOrFallback(t, "decisionTestError", "The preview request failed.")}
        </p>
      )}
      {testResult && <TestResult t={t} result={testResult} />}
    </div>
  );
}

/** Generated menu texts (cost rank), fetched after a short debounce and never stored. */
function useDecisionPreview(stepModels: string[]): { preview: DecisionPreviewResult | null; previewFailed: boolean } {
  const [preview, setPreview] = useState<{ key: string; result: DecisionPreviewResult | null } | null>(null);
  const modelsKey = stepModels.join("\n");
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      postPreview({ models: modelsKey ? modelsKey.split("\n") : [] })
        .then((result) => {
          if (!cancelled) setPreview({ key: modelsKey, result });
        })
        .catch(() => {
          if (!cancelled) setPreview({ key: modelsKey, result: null });
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [modelsKey]);
  return {
    preview: preview?.key === modelsKey ? preview.result : null,
    previewFailed: preview?.key === modelsKey && preview.result === null,
  };
}

/**
 * Combo-builder section for the `decision` router: decider, endpoint, model, connection,
 * limits, per-model descriptions and a one-off live test. Stored as `config.decision`.
 */
export default function DecisionModelSection({
  t,
  config,
  stepModels,
  onChange,
}: {
  t: any;
  config: Record<string, unknown>;
  /** Plain `provider/model` step strings of the combo being edited. */
  stepModels: string[];
  onChange: (decision: DecisionDraft) => void;
}) {
  const draft = readDecisionDraft(config);
  const { preview, previewFailed } = useDecisionPreview(stepModels);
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
      <DecisionDescriptions t={t} draft={draft} preview={preview} previewFailed={previewFailed} onChange={onChange} />
      <DecisionTestPanel t={t} draft={draft} stepModels={stepModels} />
    </Card.Section>
  );
}
