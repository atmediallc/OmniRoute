"use client";

import Checkbox from "@/shared/components/Checkbox";
import NumberInput from "@/shared/components/NumberInput";
import Select from "@/shared/components/Select";
import type { DecisionDraft } from "@/lib/combos/decisionModelDraft";
import { TASK_INTELLIGENCE_DEFAULTS, type TaskIntelligenceConfig } from "@omniroute/open-sse/services/decision/taskIntelligenceConfig.ts";

type Translator = { (key: string): string; has?: (key: string) => boolean };

function getI18nOrFallback(t: Translator, key: string, fallback: string): string {
  try {
    if (t?.has?.(key)) return t(key);
  } catch {
    // Missing locale messages must not break the builder.
  }
  return fallback;
}

/** Native-only, opt-in auxiliary task analysis. Two primary controls. */
export default function TaskIntelligenceFields({ t, draft, update, stepModels }: {
  t: Translator; draft: DecisionDraft; update: (patch: Partial<DecisionDraft>) => void; stepModels: string[];
}) {
  const current: TaskIntelligenceConfig = draft.taskIntelligence ?? { mode: "local" };
  const protectedModels = new Set(draft.decisionOnlyModels ?? []);
  const models = [...new Set(stepModels)].filter((model) => model.includes("/") &&
    !model.startsWith("auto/") && !protectedModels.has(model) &&
    !protectedModels.has(model.slice(model.indexOf("/") + 1)));
  const patch = (value: Partial<TaskIntelligenceConfig>) =>
    update({ taskIntelligence: { ...current, ...value } });
  return (
    <div className="mt-3 rounded border border-border p-3 space-y-2">
      <h4 className="text-sm font-medium text-text-main">{getI18nOrFallback(t, "taskIntelligenceTitle", "Task Intelligence")}</h4>
      <Select native label={getI18nOrFallback(t, "taskIntelligenceMode", "Analysis mode")}
        value={current.mode}
        onChange={(event) => {
          const mode = event.target.value as TaskIntelligenceConfig["mode"];
          const economy = models.find((model) => model === draft.economyModel || model.slice(model.indexOf("/") + 1) === draft.economyModel);
          patch({ mode, ...(mode !== "local" && !current.model && economy ? { model: economy } : {}) });
        }}
        options={[
          { value: "local", label: getI18nOrFallback(t, "taskIntelligenceLocal", "Local only (no additional calls)") },
          { value: "hybrid", label: getI18nOrFallback(t, "taskIntelligenceHybrid", "Hybrid (recommended)") },
          { value: "semantic", label: getI18nOrFallback(t, "taskIntelligenceSemantic", "Semantic (every request)") },
        ]} />
      {current.mode !== "local" && <>
        <Select native label={getI18nOrFallback(t, "taskIntelligenceModel", "Analysis model")}
          value={models.includes(current.model ?? "") ? current.model ?? "" : ""}
          onChange={(event) => patch({ model: event.target.value || undefined })}
          options={[{ value: "", label: getI18nOrFallback(t, "taskIntelligenceChoose", "Select an ordinary combo model") },
            ...models.map((model) => ({ value: model, label: model }))]} />
        <p className="text-xs text-text-muted">{getI18nOrFallback(t, "taskIntelligencePrivacy", "By default, the analysis model receives bounded activity labels and explicit outcome counters only, not the user's text, raw commands or tool results. Additional model usage may incur charges. If unavailable or over the time limit, Jev continues independently.")}</p>
        <details className="text-xs text-text-muted">
          <summary className="cursor-pointer">{getI18nOrFallback(t, "taskIntelligenceAdvanced", "Advanced")}</summary>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
            <NumberInput label={getI18nOrFallback(t, "taskIntelligenceConfidence", "Minimum analysis confidence")}
              min={0.5} max={0.99} step={0.01} value={current.minConfidence ?? TASK_INTELLIGENCE_DEFAULTS.minConfidence}
              onValueChange={(value) => patch({ minConfidence: value ?? undefined })} />
            <Select native label={getI18nOrFallback(t, "taskIntelligenceTimeout", "Analysis timeout")}
              value={String(current.timeoutMs ?? TASK_INTELLIGENCE_DEFAULTS.timeoutMs)}
              onChange={(event) => patch({ timeoutMs: Number(event.target.value) })}
              options={[500, 1000, 1500, 2000].map((ms) => ({ value: String(ms), label: ms + " ms" }))} />
          </div>
          <div className="mt-2">
            <Checkbox label={getI18nOrFallback(t, "taskIntelligenceShareGoal", "Share latest human instruction with analysis model")}
              checked={current.includeGoalText === true}
              onChange={(event) => patch({ includeGoalText: event.target.checked })} />
            <p>{getI18nOrFallback(t, "taskIntelligenceShareGoalHint", "Optional: sends up to 2,000 characters to the auxiliary provider. Enable only if the instruction can be shared with that provider; it may contain sensitive text.")}</p>
          </div>
        </details>
      </>}
      <p className="text-xs text-text-muted">{getI18nOrFallback(t, "taskIntelligenceAuthority", "Jev chooses the execution model when its decision is valid. The auxiliary model only provides task evidence. Live analysis is skipped when a combo budget is configured; the preview does not call the auxiliary model.")}</p>
    </div>
  );
}

