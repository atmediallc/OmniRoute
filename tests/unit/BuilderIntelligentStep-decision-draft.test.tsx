import { describe, expect, it } from "vitest";

import {
  decisionDescriptionRows,
  followsDecisionSteps,
  patchDecisionDraft,
  readDecisionDraft,
  setDecisionDescription,
  toDecisionPreviewModels,
  toDecisionPreviewSteps,
} from "@/lib/combos/decisionModelDraft";

describe("decision model drafts", () => {
  it("discards malformed stored fields without losing valid descriptions or zero confidence", () => {
    const draft = readDecisionDraft({
      decision: {
        decider: "unknown",
        wire: "unsupported",
        model: 42,
        timeoutMs: Infinity,
        minConfidence: 0,
        descriptions: { alpha: "Fast", beta: null },
      },
    });
    expect(patchDecisionDraft(draft, {})).toStrictEqual({
      decider: "systemone",
      minConfidence: 0,
      descriptions: { alpha: "Fast" },
    });
    for (const config of [null, [], { decision: [] }]) {
      expect(patchDecisionDraft(readDecisionDraft(config), {})).toStrictEqual({
        decider: "systemone",
      });
    }
  });

  it("drops settings that no longer apply when switching deciders", () => {
    const decision = {
      decider: "http",
      wire: "openai-chat",
      model: "  sample  ",
      baseUrl: "https://example.test",
      connectionId: "local",
      timeoutMs: 2000,
    };
    const draft = readDecisionDraft({ decision });
    const system = patchDecisionDraft(draft, { decider: "systemone", model: " " });
    expect(system).toStrictEqual({ decider: "systemone", connectionId: "local", timeoutMs: 2000 });
    expect(patchDecisionDraft(draft, { decider: "combo-model", timeoutMs: NaN })).toStrictEqual({
      decider: "combo-model",
      model: "  sample  ",
    });
    expect(patchDecisionDraft(draft, {})).toStrictEqual(decision);
  });

  it("preserves menu order and removes cleared descriptions without mutating previous edits", () => {
    const draft = setDecisionDescription({ decider: "systemone" }, "extra", "  precise  ");
    expect(
      decisionDescriptionRows(["beta", "alpha"], draft.descriptions, ["alpha", "extra", "pending"])
    ).toEqual([
      { key: "beta", inMenu: true },
      { key: "alpha", inMenu: true },
      { key: "extra", inMenu: false },
      { key: "pending", inMenu: false },
    ]);
    const cleared = setDecisionDescription(draft, "extra", "  ");
    expect(cleared).toStrictEqual({ decider: "systemone" });
    expect(draft.descriptions).toEqual({ extra: "  precise  " });
    expect(decisionDescriptionRows([], cleared.descriptions, ["pending"])).toEqual([
      { key: "pending", inMenu: false },
    ]);
  });

  it("previews only concrete models from mixed legacy and structured steps", () => {
    expect(
      toDecisionPreviewModels([
        " a/one ",
        " ",
        null,
        [],
        { model: "b/two" },
        { kind: "model", model: " c/three " },
        { kind: "combo-ref", model: "nested" },
        { kind: "provider-wildcard", model: "d/*" },
        { model: 12 },
        { model: " " },
      ])
    ).toEqual(["a/one", "b/two", "c/three"]);
  });
});


describe("automatic Jev inventory", () => {
  it("follows Steps even with legacy provider settings, without changing other routers", () => {
    const config = { routerStrategy: "decision", decision: { decider: "systemone" } };
    expect(followsDecisionSteps(config)).toBe(true);
    expect(followsDecisionSteps({ ...config, candidatePool: ["openai"] })).toBe(true);
    expect(followsDecisionSteps({ ...config, routerStrategy: "rules" })).toBe(false);
    expect(followsDecisionSteps({ ...config, decision: { decider: "http" } })).toBe(false);
  });

  it("adds and removes rows from the current menu, ignoring stored orphan roles", () => {
    const descriptions = { sol: "Advanced", deepseek: "Economy" };
    expect(decisionDescriptionRows(["sol", "deepseek"], descriptions, [], false).map(r => r.key)).toEqual(["sol", "deepseek"]);
    expect(decisionDescriptionRows(["deepseek", "terra"], descriptions, ["sol"], false).map(r => r.key)).toEqual(["deepseek", "terra"]);
    expect(decisionDescriptionRows([], descriptions, ["sol"], false)).toEqual([]);
  });
});


it("projects references and direct membership without sending account or prompt metadata", () => {
  expect(toDecisionPreviewSteps([
    { kind: "combo-ref", comboName: "child", prompt: "private" },
    { kind: "model", model: "flash", providerId: "orca", connectionId: "secret" },
    { model: "legacy-child" },
  ])).toEqual([
    { kind: "combo-ref", comboName: "child" },
    { kind: "model", model: "flash", providerId: "orca" },
    "legacy-child",
  ]);
});
