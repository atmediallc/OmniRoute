// @vitest-environment jsdom
//
// Decision routing, step 10: the combo builder section for the `decision` router. It shows
// only for that strategy, writes a `config.decision` block that comboRuntimeConfigSchema
// accepts, never offers an API-key field, shows generated descriptions as placeholders and
// stores only what the operator typed, and runs a one-off test through the preview route.
import React, { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "use-intl/core";

import BuilderIntelligentStep from "../../src/app/(dashboard)/dashboard/combos/BuilderIntelligentStep";
import enMessages from "../../src/i18n/messages/en.json";
import { comboRuntimeConfigSchema } from "../../src/shared/validation/schemas/combo";

const t = createTranslator({
  locale: "en",
  messages: enMessages as unknown as Record<string, unknown>,
  namespace: "combos",
});
const fetchMock = vi.fn<typeof fetch>();
const generated = {
  cheap: "Model cheap; estimated cost $1 per 1M tokens (cost rank 1 of 2, 1 = cheapest)",
  capable: "Model capable; estimated cost $10 per 1M tokens (cost rank 2 of 2, 1 = cheapest)",
};

function Harness({
  initial,
  onConfig,
}: {
  initial: Record<string, unknown>;
  onConfig: (config: Record<string, unknown>) => void;
}) {
  const [config, setConfig] = useState(initial);
  return (
    <BuilderIntelligentStep
      t={t}
      config={config}
      activeProviders={[
        { providerId: "openai", displayName: "OpenAI", models: [{ id: "cheap", name: "Cheap" }, { id: "classifier", name: "Classifier" }] },
        { providerId: "anthropic", displayName: "Anthropic", models: [{ id: "capable", name: "Capable" }] },
      ]}
      stepModels={["openai/cheap", "anthropic/capable"]}
      onChange={(next) => {
        setConfig(next);
        onConfig(next);
      }}
    />
  );
}

const lastDecision = (onConfig: ReturnType<typeof vi.fn>) =>
  (onConfig.mock.calls.at(-1)?.[0] as Record<string, unknown>).decision as Record<string, unknown>;

describe("DecisionModelSection", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    // A fresh Response per call: the builder also fetches other routes, and a body reads once.
    fetchMock.mockImplementation(async () =>
      Response.json({ menu: ["cheap", "capable"], generated })
    );
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("stays hidden (and silent) for other router strategies", () => {
    render(<Harness initial={{ routerStrategy: "rules" }} onConfig={() => {}} />);
    expect(screen.queryByText("Decision router")).toBeNull();
    const previewCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes("/api/combos/decision-preview")
    );
    expect(previewCalls).toHaveLength(0);
  });

  it("other deciders retain their advanced decision policies", () => {
    const onConfig = vi.fn();
    render(<Harness initial={{ routerStrategy: "decision", decision: { decider: "http" } }} onConfig={onConfig} />);
    fireEvent.click(screen.getByText("Advanced settings"));
    fireEvent.click(screen.getByLabelText("Preserve decision order"));
    fireEvent.click(screen.getByLabelText("Rank fallbacks by decision probabilities"));
    fireEvent.click(screen.getByLabelText("Include context size and tool requirements"));
    fireEvent.change(screen.getByLabelText("Task decision cache (minutes)"), {
      target: { value: "30" },
    });
    expect(lastDecision(onConfig)).toMatchObject({
      preserveDecisionOrder: true,
      semanticFailover: true,
      contextAware: true,
      taskCacheMinutes: 30,
    });
  });

  it("edits and clears the decision candidate limit without changing the provider pool", () => {
    const onConfig = vi.fn();
    render(
      <Harness
        initial={{ routerStrategy: "decision", candidatePool: ["openai", "anthropic"] }}
        onConfig={onConfig}
      />
    );
    fireEvent.click(screen.getByText("Advanced settings"));
    const field = screen.getByLabelText("Decision candidate limit (models)");
    fireEvent.change(field, { target: { value: "6" } });
    expect(lastDecision(onConfig).maxCandidates).toBe(6);
    expect(onConfig.mock.calls.at(-1)?.[0].candidatePool).toEqual(["openai", "anthropic"]);
    expect(comboRuntimeConfigSchema.safeParse(onConfig.mock.calls.at(-1)?.[0]).success).toBe(true);
    fireEvent.change(field, { target: { value: "auto" } });
    expect(lastDecision(onConfig).maxCandidates).toBeUndefined();
  });

  it("offers a simple native-only task intelligence section and saves an ordinary classifier", () => {
    const onConfig = vi.fn();
    render(<Harness initial={{ routerStrategy: "decision", decision: { decider: "systemone", economyModel: "cheap", decisionOnlyModels: ["capable"] } }} onConfig={onConfig} />);
    expect(screen.getByText("Task Intelligence")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Analysis mode"), { target: { value: "hybrid" } });
    expect((screen.getByRole("button", { name: "Select: Cheap (OpenAI)" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Select: Capable (Anthropic)" })).toBeNull();
    expect(lastDecision(onConfig).taskIntelligence).toMatchObject({ mode: "hybrid", model: "openai/cheap" });
    fireEvent.change(screen.getByLabelText("Search model inventory"), { target: { value: "openai/classifier" } });
    expect(screen.queryByRole("button", { name: "Select: Cheap (OpenAI)" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Select: Classifier (OpenAI)" }));
    expect(lastDecision(onConfig).taskIntelligence).toMatchObject({ mode: "hybrid", model: "openai/classifier" });
    expect(comboRuntimeConfigSchema.safeParse(onConfig.mock.calls.at(-1)?.[0]).success).toBe(true);
    fireEvent.change(screen.getByLabelText("Decider"), { target: { value: "http" } });
    expect(screen.queryByText("Task Intelligence")).toBeNull();
  });

  it("offers the three deciders and no API-key field", () => {
    render(<Harness initial={{ routerStrategy: "decision" }} onConfig={() => {}} />);
    expect(screen.getByText("Decision router")).toBeTruthy();
    const decider = screen.getByLabelText("Decider") as HTMLSelectElement;
    expect([...decider.options].map((option) => option.value)).toEqual([
      "systemone",
      "http",
      "combo-model",
    ]);
    expect(screen.queryByLabelText(/api key/i)).toBeNull();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it("writes an http decider block the combo schema accepts", () => {
    const onConfig = vi.fn();
    render(<Harness initial={{ routerStrategy: "decision" }} onConfig={onConfig} />);
    fireEvent.change(screen.getByLabelText("Decider"), { target: { value: "http" } });
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://decider.example/v1" },
    });
    fireEvent.change(screen.getByLabelText("Wire format"), { target: { value: "openai-chat" } });
    fireEvent.change(screen.getByLabelText("Decision model"), { target: { value: "qwen-small" } });
    fireEvent.click(screen.getByText("Advanced settings"));
    fireEvent.change(screen.getByLabelText("Connection ID (optional)"), {
      target: { value: "conn-1" },
    });
    fireEvent.change(screen.getByLabelText("Timeout (ms)"), { target: { value: "1500" } });
    const decision = lastDecision(onConfig);
    expect(decision).toEqual({
      decider: "http",
      baseUrl: "https://decider.example/v1",
      wire: "openai-chat",
      model: "qwen-small",
      connectionId: "conn-1",
      timeoutMs: 1500,
    });
    expect(
      comboRuntimeConfigSchema.safeParse({ routerStrategy: "decision", decision }).success
    ).toBe(true);
  });

  it("combo-model hides the connection field and drops http-only fields", () => {
    const onConfig = vi.fn();
    render(
      <Harness
        initial={{
          routerStrategy: "decision",
          decision: { decider: "http", baseUrl: "https://d.example", connectionId: "c" },
        }}
        onConfig={onConfig}
      />
    );
    fireEvent.change(screen.getByLabelText("Decider"), { target: { value: "combo-model" } });
    expect(screen.queryByLabelText("Connection ID (optional)")).toBeNull();
    expect(screen.queryByLabelText("Base URL")).toBeNull();
    expect(lastDecision(onConfig)).toEqual({ decider: "combo-model" });
  });

  it("shows generated text as placeholder and stores only typed descriptions", async () => {
    const onConfig = vi.fn();
    render(<Harness initial={{ routerStrategy: "decision" }} onConfig={onConfig} />);
    const cheap = (await screen.findByLabelText(
      "cheap",
      {},
      { timeout: 8000 }
    )) as HTMLInputElement;
    await waitFor(() => expect(cheap.placeholder).toBe(generated.cheap));
    fireEvent.change(cheap, { target: { value: "Fast drafts" } });
    expect(lastDecision(onConfig)).toEqual({
      decider: "systemone",
      descriptions: { cheap: "Fast drafts" },
    });
  });

  it("stores and removes a decision-only model through the dashboard", async () => {
    const onConfig = vi.fn();
    render(<Harness initial={{ routerStrategy: "decision" }} onConfig={onConfig} />);
    const checkbox = await screen.findByLabelText(
      "capable: Decision only (no automatic fallback)",
      {},
      { timeout: 8000 }
    );
    fireEvent.click(checkbox);
    expect(lastDecision(onConfig).decisionOnlyModels).toEqual(["capable"]);
    fireEvent.click(checkbox);
    expect(lastDecision(onConfig).decisionOnlyModels).toBeUndefined();
  });

  it("assigns roles directly from model descriptions and preserves advanced values", async () => {
    const onConfig = vi.fn();
    render(
      <Harness
        initial={{
          routerStrategy: "decision",
          decision: {
            decider: "systemone",
            taskCacheMinutes: 5,
            minConfidence: 0.65,
            decisionOnlyModels: ["cheap", "capable"],
          },
        }}
        onConfig={onConfig}
      />
    );
    const cheap = await screen.findByLabelText("cheap: Model role", {}, { timeout: 8000 });
    const capable = await screen.findByLabelText("capable: Model role", {}, { timeout: 8000 });
    fireEvent.change(cheap, { target: { value: "economy" } });
    expect(lastDecision(onConfig)).toMatchObject({
      economyModel: "cheap",
      decisionOnlyModels: ["capable"],
      minConfidence: 0.65,
      taskCacheMinutes: 5,
    });
    expect(
      (screen.getByLabelText("cheap: Decision only (no automatic fallback)") as HTMLInputElement)
        .disabled
    ).toBe(true);
    fireEvent.change(capable, { target: { value: "strategic" } });
    expect(lastDecision(onConfig)).toMatchObject({
      economyModel: "cheap",
      strategicModel: "capable",
      decisionOnlyModels: ["capable"],
    });
    fireEvent.change(capable, { target: { value: "economy" } });
    expect(lastDecision(onConfig)).toMatchObject({ economyModel: "capable" });
    expect(lastDecision(onConfig).strategicModel).toBeUndefined();
    expect(lastDecision(onConfig).decisionOnlyModels).toBeUndefined();
    expect((cheap as HTMLSelectElement).value).toBe("standard");
    fireEvent.change(capable, { target: { value: "standard" } });
    expect(lastDecision(onConfig).economyModel).toBeUndefined();
    expect(comboRuntimeConfigSchema.safeParse(onConfig.mock.calls.at(-1)?.[0]).success).toBe(true);
  });

  it("stores specialist roles without silently changing fallback eligibility", async () => {
    const onConfig = vi.fn();
    render(<Harness initial={{ routerStrategy: "decision" }} onConfig={onConfig} />);
    const capable = await screen.findByLabelText("capable: Model role", {}, { timeout: 8000 });
    fireEvent.change(capable, { target: { value: "advanced" } });
    expect(lastDecision(onConfig).modelRoles).toEqual({ capable: "advanced" });
    expect(lastDecision(onConfig).decisionOnlyModels).toBeUndefined();
    fireEvent.change(capable, { target: { value: "research" } });
    expect(lastDecision(onConfig).modelRoles).toEqual({ capable: "research" });
    fireEvent.change(capable, { target: { value: "standard" } });
    expect(lastDecision(onConfig).modelRoles).toBeUndefined();
    expect(comboRuntimeConfigSchema.safeParse(onConfig.mock.calls.at(-1)?.[0]).success).toBe(true);
  });

  it("keeps advanced settings collapsed and retains existing combined roles", async () => {
    const onConfig = vi.fn();
    render(
      <Harness
        initial={{
          routerStrategy: "decision",
          decision: {
            decider: "systemone",
            economyModel: "cheap",
            strategicModel: "cheap",
            confidenceFloor: 0.3,
            confidenceMargin: 0.15,
          },
        }}
        onConfig={onConfig}
      />
    );
    const cheap = (await screen.findByLabelText(
      "cheap: Model role",
      {},
      { timeout: 8000 }
    )) as HTMLSelectElement;
    expect(cheap.value).toBe("both");
    expect(screen.getByText("Advanced settings").closest("details")?.open).toBe(false);
    expect(onConfig).not.toHaveBeenCalled();
    fireEvent.change(cheap, { target: { value: "strategic" } });
    expect(lastDecision(onConfig)).toMatchObject({
      strategicModel: "cheap",
      confidenceFloor: 0.3,
      confidenceMargin: 0.15,
    });
    expect(lastDecision(onConfig).economyModel).toBeUndefined();
  });

  it("runs a one-off test through the preview route and shows the choice", async () => {
    render(<Harness initial={{ routerStrategy: "decision" }} onConfig={() => {}} />);
    await screen.findByLabelText("cheap", {}, { timeout: 8000 });
    fetchMock.mockResolvedValueOnce(
      Response.json({
        menu: ["cheap", "capable"],
        generated,
        test: {
          status: "selected",
          choice: "capable",
          confidence: 0.81,
          probabilities: { capable: 0.81, cheap: 0.19 },
          latencyMs: 42,
        },
      })
    );
    fireEvent.click(screen.getByText("Test decision"));
    fireEvent.change(screen.getByPlaceholderText("Example prompt"), {
      target: { value: "prove this theorem" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Test" }));
    });
    await screen.findByText("capable", { selector: "span.font-semibold" }, { timeout: 8000 });
    const [, init] = fetchMock.mock.calls
      .filter(([url]) => String(url).includes("/api/combos/decision-preview"))
      .at(-1) as [string, RequestInit];
    const requestBody = JSON.parse(String(init.body));
    expect(requestBody).toMatchObject({
      models: ["openai/cheap", "anthropic/capable"],
      decision: { decider: "systemone" },
      prompt: "prove this theorem",
    });
    expect(requestBody.weights).toBeDefined();
  });
  it("forwards the saved weighted pack and resolved weights to the decision test", async () => {
    render(
      <Harness
        initial={{
          routerStrategy: "decision",
          modePack: "quality-cost-balanced",
          decision: { decider: "systemone", decisionMethod: "multi" },
        }}
        onConfig={() => {}}
      />
    );
    await screen.findByLabelText("cheap", {}, { timeout: 8000 });
    fetchMock.mockResolvedValueOnce(
      Response.json({
        menu: ["cheap", "capable"],
        generated,
        test: {
          status: "selected",
          choice: "cheap",
          confidence: 0.8,
          probabilities: { cheap: 0.7, capable: 0.3 },
          latencyMs: 12,
        },
      })
    );
    fireEvent.click(screen.getByText("Test decision"));
    fireEvent.change(screen.getByPlaceholderText("Example prompt"), {
      target: { value: "fix a typo" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Test" }));
    });
    await screen.findByText(
      "cheap",
      { selector: "span.font-mono.font-semibold" },
      { timeout: 8000 }
    );
    const [, init] = fetchMock.mock.calls
      .filter(([url]) => String(url).includes("/api/combos/decision-preview"))
      .at(-1) as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as {
      modePack?: string;
      weights?: { quality?: number; costInv?: number };
    };
    expect(body.modePack).toBe("quality-cost-balanced");
    expect(body.weights?.quality).toBeCloseTo(0.35, 4);
    expect(body.weights?.costInv).toBeCloseTo(0.3, 4);
  });

  it("does not present a rejected decision as a selected model", async () => {
    render(
      <Harness
        initial={{
          routerStrategy: "decision",
          decision: { decider: "systemone", decisionMethod: "multi" },
        }}
        onConfig={() => {}}
      />
    );
    await screen.findByLabelText("cheap", {}, { timeout: 8000 });
    fetchMock.mockResolvedValueOnce(
      Response.json({
        menu: ["cheap", "capable"],
        generated,
        test: {
          status: "fallback",
          reason: "low_confidence",
          confidence: 0.4,
          probabilities: { cheap: 0.4, capable: 0.6 },
          latencyMs: 12,
        },
      })
    );
    fireEvent.click(screen.getByText("Test decision"));
    fireEvent.change(screen.getByPlaceholderText("Example prompt"), {
      target: { value: "migrate production data" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Test" }));
    });
    await screen.findByText("No model accepted", {}, { timeout: 8000 });
    expect(screen.queryByText("capable", { selector: "span.font-mono.font-semibold" })).toBeNull();
  });

  it("hides the legacy method selector but preserves a saved decisionMethod", async () => {
    const onConfig = vi.fn();
    render(
      <Harness
        initial={{
          routerStrategy: "decision",
          decision: { decider: "systemone", decisionMethod: "multi" },
        }}
        onConfig={onConfig}
      />
    );
    await screen.findByLabelText("cheap", {}, { timeout: 8000 });
    expect(screen.queryByLabelText("Decision method")).toBeNull();
    expect(onConfig).not.toHaveBeenCalled();
  });
  it("native Jev hides obsolete policy knobs while keeping essential settings", () => {
    render(<Harness initial={{
      routerStrategy: "decision",
      decision: { decider: "systemone", minConfidence: 0.5, taskCacheMinutes: 15 },
    }} onConfig={() => {}} />);
    fireEvent.click(screen.getByText("Advanced settings"));
    for (const label of [
      "Minimum confidence", "Adaptive confidence floor (optional)",
      "Adaptive top-two probability margin (optional)", "Task decision cache (minutes)",
      "Preserve decision order", "Rank fallbacks by decision probabilities",
      "Include context size and tool requirements", "Include catalog costs with custom descriptions",
      "Reevaluate on agentic task phase changes",
    ]) expect(screen.queryByLabelText(label)).toBeNull();
    expect(screen.getByLabelText("Decision model")).toBeTruthy();
    expect(screen.getByLabelText("Timeout (ms)")).toBeTruthy();
    expect(screen.getByLabelText("Decision candidate limit (models)")).toBeTruthy();
  });
});
