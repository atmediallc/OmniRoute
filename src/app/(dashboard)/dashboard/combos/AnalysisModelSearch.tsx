"use client";

import { useMemo, useState } from "react";
import Button from "@/shared/components/Button";
import Icon from "@/shared/components/Icon";
import Input from "@/shared/components/Input";
import { filterGlobalModelList, type ComboBuilderGlobalModelEntry } from "@/lib/combos/builderDraft";

type Translator = { (key: string, values?: Record<string, unknown>): string; has?: (key: string) => boolean };
const PAGE_SIZE = 50;
const QUICK_PRESETS = ["DeepSeek", "Flash", "GPT", "Gemini", "Kimi", "Qwen", "Sonnet"];

function label(t: Translator, key: string, fallback: string, values?: Record<string, unknown>) {
  try {
    return t.has?.(key) ? t(key, values) : fallback;
  } catch {
    return fallback;
  }
}

/** Single-model variant of the global inventory search. Never adds combo steps. */
export default function AnalysisModelSearch({ t, entries, selected, onSelect }: {
  t: Translator;
  entries: ComboBuilderGlobalModelEntry[];
  selected?: string;
  onSelect: (model: string | undefined) => void;
}) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const unique = useMemo(() => [...new Map(entries.map((entry) => [entry.step.model, entry])).values()], [entries]);
  const matches = useMemo(() => filterGlobalModelList(unique, query), [unique, query]);
  const current = unique.find((entry) => entry.step.model === selected);
  const pageCount = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const search = (value: string) => {
    setQuery(value);
    setPage(0);
  };
  const title = label(t, "taskIntelligenceModel", "Analysis model");
  return (
    <section aria-label={title} className="space-y-2 rounded border border-border p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-text-main">{title}</span>
        <span role="status" className="text-xs text-text-muted">
          {matches.length} / {unique.length}
        </span>
      </div>
      {selected && (
        <div className="flex items-center justify-between gap-2 rounded border border-border bg-surface px-3 py-2">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-text-main truncate">{current?.modelName ?? selected}</div>
            <div className="text-xs text-text-muted break-all">{current?.providerName ? current.providerName + " · " : ""}{selected}</div>
          </div>
          <Button type="button" variant="ghost" size="sm" onClick={() => onSelect(undefined)}
            aria-label={label(t, "builderGlobalClearSelection", "Clear selection")}>
            <Icon name="close" size={14} />
          </Button>
        </div>
      )}
      {selected && !current && <p role="status" className="text-xs text-text-muted">
        {label(t, "taskIntelligenceMissing", "Saved analysis model is no longer eligible in the inventory. Select another model.")}
      </p>}
      <div className="relative">
        <Input type="text" icon="search" value={query} onChange={(event) => search(event.target.value)}
          aria-label={label(t, "taskIntelligenceSearch", "Search model inventory")}
          placeholder={label(t, "builderGlobalSearchPlaceholder", "Search models across all providers...")}
          inputClassName="pe-8" />
        {query && <Button type="button" variant="ghost" size="icon-sm" tone="muted"
          className="absolute end-1 top-1/2 -translate-y-1/2" onClick={() => search("")}
          aria-label={label(t, "clearSearch", "Clear search")}><Icon name="close" size={14} /></Button>}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <span className="ci-eyebrow me-1" data-weight="medium">{label(t, "builderGlobalShortcuts", "Shortcuts:")}</span>
        {QUICK_PRESETS.map((preset) => <Button key={preset} type="button" size="sm"
          variant={query.toLowerCase() === preset.toLowerCase() ? "secondary" : "ghost"}
          aria-pressed={query.toLowerCase() === preset.toLowerCase()}
          onClick={() => search(preset.toLowerCase())} className="rounded-full">{preset}</Button>)}
      </div>
      <div className="max-h-[220px] overflow-y-auto rounded border border-border bg-surface divide-y divide-border">
        {matches.length === 0 && <p className="p-4 text-center text-xs text-text-muted">
          {label(t, "builderGlobalNoResults", "No model found.", { query })}
        </p>}
        {matches.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE).map((entry) => {
          const active = entry.step.model === selected;
          return <div key={entry.step.model} className="flex items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-bg-subtle">
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-text-main truncate">{entry.modelName}</div>
              <div className="text-text-muted truncate">{entry.providerName} ({label(t, "builderGlobalAccountCount", String(entry.connectionCount) + " accounts", { count: entry.connectionCount })})</div>
              <div className="text-text-muted truncate">{entry.step.model}</div>
            </div>
            <Button type="button" size="sm" variant="secondary" disabled={active}
              aria-label={"Select: " + entry.modelName + " (" + entry.providerName + ")"}
              aria-pressed={active} onClick={() => onSelect(entry.step.model)} className="shrink-0">
              {active ? <Icon name="check" size={14} /> : label(t, "taskIntelligenceSelect", "Select")}
            </Button>
          </div>;
        })}
      </div>
      {pageCount > 1 && <div className="flex items-center justify-between gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={currentPage === 0}
          onClick={() => setPage(currentPage - 1)}>{label(t, "previous", "Previous")}</Button>
        <span className="text-xs text-text-muted">{currentPage + 1} / {pageCount}</span>
        <Button type="button" size="sm" variant="ghost" disabled={currentPage + 1 >= pageCount}
          onClick={() => setPage(currentPage + 1)}>{label(t, "next", "Next")}</Button>
      </div>}
    </section>
  );
}
