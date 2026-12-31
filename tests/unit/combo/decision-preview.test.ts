/**
 * Decision routing, step 9 (library): the combo-builder preview. Without a prompt it only
 * builds the menu and the generated descriptions (no decider, no credential, no fetch).
 * With a prompt it runs one decision, behind the same COMBO_DECISION_ROUTER_ENABLED flag.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { buildDecisionPreview } from "../../../src/lib/combos/decisionPreview.ts";
import type { Decider } from "../../../open-sse/services/decision/types.ts";

const pricing = async (_provider: string, model: string) =>
  model === "gpt-4o-mini" ? { input: 1, output: 1 } : { input: 10, output: 10 };
const models = ["openai/gpt-4o-mini", "openai/gpt-4o", "openai/gpt-4o-mini"];

function spy(result: Awaited<ReturnType<Decider>>) {
  let created = 0;
  return {
    created: () => created,
    createDecider: () => {
      created += 1;
      return (async () => result) as Decider;
    },
  };
}

test("without a prompt: menu + generated descriptions, no decider", async () => {
  const s = spy({ ok: false, reason: "timeout" });
  const result = await buildDecisionPreview(
    { models, decision: { decider: "systemone" } },
    { getPricing: pricing, isEnabled: () => true, createDecider: s.createDecider }
  );
  assert.deepEqual(result.menu, ["gpt-4o-mini", "gpt-4o"]);
  assert.match(result.generated["gpt-4o-mini"], /cost rank 1 of 2/);
  assert.equal(result.test, undefined);
  assert.equal(s.created(), 0);
});

test("with a prompt and the flag off: skipped (disabled), no decider", async () => {
  const s = spy({ ok: false, reason: "timeout" });
  const result = await buildDecisionPreview(
    { models, decision: { decider: "systemone" }, prompt: "hello" },
    { getPricing: pricing, isEnabled: () => false, createDecider: s.createDecider }
  );
  assert.deepEqual(result.test, { status: "skipped", reason: "disabled" });
  assert.equal(s.created(), 0);
});

test("with a prompt: selected answer, failure reason, and the live-only combo-model", async () => {
  const selected = await buildDecisionPreview(
    { models, decision: { decider: "systemone" }, prompt: "hello" },
    {
      getPricing: pricing,
      isEnabled: () => true,
      createDecider: spy({
        ok: true,
        choice: "gpt-4o",
        confidence: 0.7,
        probabilities: { "gpt-4o": 0.7, "gpt-4o-mini": 0.3 },
        backendModel: "jev-1",
        latencyMs: 12,
      }).createDecider,
    }
  );
  assert.equal(selected.test?.status, "selected");
  assert.equal(selected.test?.choice, "gpt-4o");
  assert.equal(selected.test?.confidence, 0.7);

  const failed = await buildDecisionPreview(
    { models, decision: { decider: "systemone" }, prompt: "hello" },
    {
      getPricing: pricing,
      isEnabled: () => true,
      createDecider: spy({ ok: false, reason: "http_error", status: 401 }).createDecider,
    }
  );
  assert.deepEqual(failed.test, { status: "failed", reason: "http_error", httpStatus: 401 });

  const s = spy({ ok: false, reason: "timeout" });
  const comboModel = await buildDecisionPreview(
    { models, decision: { decider: "combo-model", model: "openai/gpt-4o-mini" }, prompt: "hi" },
    { getPricing: pricing, isEnabled: () => true, createDecider: s.createDecider }
  );
  assert.deepEqual(comboModel.test, { status: "skipped", reason: "live_request_only" });
  assert.equal(s.created(), 0);

  const missing = await buildDecisionPreview(
    { models, prompt: "hi" },
    { getPricing: pricing, isEnabled: () => true, createDecider: s.createDecider }
  );
  assert.deepEqual(missing.test, { status: "skipped", reason: "not_configured" });
});

test("preview labels below-threshold answers as fallback, not accepted selection", async () => {
  const result = await buildDecisionPreview(
    { models, decision: { decider: "http", baseUrl: "https://d.invalid", minConfidence: 0.65 }, prompt: "hello" },
    {
      getPricing: pricing,
      isEnabled: () => true,
      createDecider: spy({
        ok: true,
        choice: "gpt-4o",
        confidence: 0.4,
        probabilities: { "gpt-4o": 0.4, "gpt-4o-mini": 0.6 },
        latencyMs: 2,
      }).createDecider,
    }
  );
  assert.equal(result.test?.status, "fallback");
  assert.equal(result.test?.reason, "low_confidence");
  assert.equal(result.test?.confidence, 0.4);
  assert.equal(result.test?.choice, undefined);
});

test("preview simulation marks unknown catalog prices instead of quoting a median", async () => {
  const result = await buildDecisionPreview(
    {
      models,
      decision: { decider: "systemone" },
      scenario: { estimatedInputTokens: 1000, requiresTools: false },
    },
    { getPricing: async () => null, isEnabled: () => true, contextLimit: () => 100000 }
  );
  assert.equal(result.simulation?.candidates[0].pricingSource, "unknown");
  assert.equal(result.simulation?.candidates[1].pricingSource, "unknown");
});

test("scenario excludes incompatible or over-budget models and protects ordinary fallback", async () => {
  const selected = spy({
    ok: true,
    choice: "gpt-4o-mini",
    confidence: 0.9,
    probabilities: { "gpt-4o-mini": 0.9, "gpt-4o": 0.1 },
    latencyMs: 1,
  });
  const result = await buildDecisionPreview(
    {
      models,
      decision: { decider: "systemone", decisionOnlyModels: ["gpt-4o"], semanticFailover: true },
      prompt: "implement",
      scenario: { estimatedInputTokens: 10000, requiresTools: true, budgetCap: 0.02 },
    },
    {
      getPricing: pricing,
      isEnabled: () => true,
      createDecider: selected.createDecider,
      contextLimit: () => 100000,
      supportsTools: () => true,
      supportsEmulatedTools: () => false,
    }
  );
  assert.deepEqual(result.menu, ["gpt-4o-mini"]);
  assert.deepEqual(result.simulation?.fallbackOrder, ["openai/gpt-4o-mini"]);
  assert.deepEqual(result.simulation?.candidates[1].excluded, ["budget"]);
  assert.equal(selected.created(), 0);
});

test("scenario never puts an unselected decision-only model in the accepted tail", async () => {
  const selected = spy({
    ok: true,
    choice: "gpt-4o-mini",
    confidence: 0.9,
    probabilities: { "gpt-4o-mini": 0.9, "gpt-4o": 0.1 },
    latencyMs: 1,
  });
  const result = await buildDecisionPreview(
    {
      models,
      decision: { decider: "systemone", semanticFailover: true, decisionOnlyModels: ["gpt-4o"] },
      prompt: "implement",
      scenario: { estimatedInputTokens: 1000, requiresTools: false },
    },
    {
      getPricing: pricing,
      isEnabled: () => true,
      createDecider: selected.createDecider,
      contextLimit: () => 100000,
    }
  );
  assert.equal(result.test?.status, "selected");
  assert.deepEqual(result.simulation?.fallbackOrder, ["openai/gpt-4o-mini"]);
});

test("preview uses the configured menu limit without truncating ordinary recovery candidates", async () => {
  const result = await buildDecisionPreview(
    {
      models: [...models, "openai/gpt-4.1"],
      decision: { decider: "systemone", maxCandidates: 2 },
      scenario: { estimatedInputTokens: 1000, requiresTools: false },
    },
    { getPricing: pricing, contextLimit: () => 100000 }
  );
  assert.deepEqual(result.menu, ["gpt-4o-mini", "gpt-4o"]);
  assert.equal(result.simulation?.fallbackOrder.length, 3);
});

test("preview shares active weights and phase without local risk scoring", async () => {
  let instructions = "";
  const result = await buildDecisionPreview(
    {
      models,
      modePack: "quality-cost-balanced",
      decision: {
        decider: "systemone",
        phaseAware: true,
        economyModel: "gpt-4o-mini",
        strategicModel: "gpt-4o",
        minConfidence: 0.65,
      },
      prompt: "Design architecture",
      scenario: { estimatedInputTokens: 1000, requiresTools: false },
    },
    {
      getPricing: pricing,
      isEnabled: () => true,
      contextLimit: () => 100000,
      createDecider: () => async (request) => {
        instructions = request.instructions ?? "";
        return {
          ok: true,
          choice: "gpt-4o",
          confidence: 0.4,
          probabilities: { "gpt-4o": 0.6, "gpt-4o-mini": 0.4 },
          latencyMs: 1,
        };
      },
    }
  );
  assert.equal(result.test?.status, "selected");
  assert.equal(result.test?.choice, "gpt-4o");
  assert.equal(result.simulation?.taskPhase, "architecture");
  assert.deepEqual(result.simulation?.fallbackOrder, ["openai/gpt-4o", "openai/gpt-4o-mini"]);
  assert.match(instructions, /quality 0\.35/);
  assert.match(instructions, /Current local task phase: architecture/);
  assert.doesNotMatch(instructions, /Task risk:|Quality\/cost policy/);
});

test("Jev priority preview accepts high confidence even if optional assessment is missing", async () => {
  const result = await buildDecisionPreview(
    {
      models,
      modePack: "quality-cost-balanced",
      decision: {
        decider: "systemone",
        decisionMethod: "multi",
        minConfidence: 0.5,
        decisionOnlyModels: ["gpt-4o"],
      },
      prompt: "Design architecture",
      scenario: { estimatedInputTokens: 1000, requiresTools: false },
    },
    {
      getPricing: pricing,
      isEnabled: () => true,
      contextLimit: () => 100000,
      createDecider: () => async () => ({
        ok: true,
        choice: "gpt-4o",
        confidence: 0.98,
        probabilities: { "gpt-4o": 0.98, "gpt-4o-mini": 0.02 },
        latencyMs: 1,
      }),
    }
  );
  assert.equal(result.test?.status, "selected");
  assert.equal(result.test?.choice, "gpt-4o");
  assert.equal(result.simulation?.fallbackOrder[0], "openai/gpt-4o");
});

test("preview excludes provider-qualified decision-only IDs from ordinary fallback", async () => {
  const result = await buildDecisionPreview(
    {
      models,
      decision: { decider: "systemone", decisionOnlyModels: ["openai/gpt-4o"] },
      scenario: { estimatedInputTokens: 1000, requiresTools: false },
    },
    { getPricing: pricing, isEnabled: () => true, contextLimit: () => 100000 }
  );
  assert.equal(result.simulation?.candidates.find((c) => c.model === "gpt-4o")?.decisionOnly, true);
  assert.deepEqual(result.simulation?.fallbackOrder, ["openai/gpt-4o-mini"]);
});

test("preview applies the runtime budget estimate to unknown catalog prices", async () => {
  const result = await buildDecisionPreview(
    {
      models,
      decision: { decider: "systemone" },
      scenario: { estimatedInputTokens: 10000, requiresTools: false, budgetCap: 0.005 },
    },
    { getPricing: async () => null, isEnabled: () => true, contextLimit: () => 100000 }
  );
  assert.deepEqual(result.menu, []);
  assert.deepEqual(result.simulation?.fallbackOrder, []);
  assert.ok(
    result.simulation?.candidates.every(
      (c) => c.pricingSource === "unknown" && c.excluded.includes("budget")
    )
  );
});

test("preview asks Jev for a sole protected target rather than simulating an ordinary fallback", async () => {
  const s = spy({ ok: true, choice: "gpt-4o", confidence: 1,
    probabilities: { "gpt-4o": 1 }, latencyMs: 1 });
  const result = await buildDecisionPreview({
    models: ["openai/gpt-4o"], decision: { decider: "systemone", decisionOnlyModels: ["gpt-4o"] },
    prompt: "Review architecture", scenario: { estimatedInputTokens: 1000, requiresTools: false },
  }, { getPricing: pricing, isEnabled: () => true, contextLimit: () => 100000, createDecider: s.createDecider });
  assert.equal(s.created(), 1);
  assert.equal(result.test?.choice, "gpt-4o");
  assert.deepEqual(result.simulation?.fallbackOrder, ["openai/gpt-4o"]);
});

test("native preview bounds a stalled decision and sanitizes thrown errors", async () => {
  const input = {
    models,
    decision: { decider: "systemone" as const, timeoutMs: 100 },
    prompt: "Review the architecture",
  };
  const deps = { getPricing: pricing, isEnabled: () => true };
  const timed = await buildDecisionPreview(input, {
    ...deps,
    createDecider: () => () => new Promise<Awaited<ReturnType<Decider>>>(() => {}),
  });
  assert.deepEqual(timed.test, { status: "failed", reason: "timeout" });
  const failed = await buildDecisionPreview(input, {
    ...deps,
    createDecider: () => { throw new Error("PRIVATE CREDENTIAL ERROR"); },
  });
  assert.deepEqual(failed.test, { status: "failed", reason: "network_error" });
});

test("a single distinct option skips the decider even when the prompt is present", async () => {
  const s = spy({ ok: false, reason: "timeout" });
  const result = await buildDecisionPreview(
    {
      models: ["openai/gpt-4o", "openai/gpt-4o"],
      decision: { decider: "systemone" },
      prompt: "hello",
    },
    { getPricing: pricing, isEnabled: () => true, createDecider: s.createDecider }
  );
  assert.deepEqual(result.menu, ["gpt-4o"]);
  assert.deepEqual(result.test, { status: "skipped", reason: "single_option" });
  assert.equal(s.created(), 0);
});

test("preview reports a timeout without inventing an HTTP status", async () => {
  const s = spy({ ok: false, reason: "timeout" });
  const result = await buildDecisionPreview(
    { models, decision: { decider: "systemone" }, prompt: "hello" },
    { getPricing: pricing, isEnabled: () => true, createDecider: s.createDecider }
  );
  assert.equal(s.created(), 1);
  assert.deepEqual(result.test, { status: "failed", reason: "timeout" });
});

test("preview passes the override to the decider but retains the generated description", async () => {
  const result = await buildDecisionPreview(
    {
      models,
      decision: { decider: "systemone", descriptions: { "gpt-4o": "Detailed answers" } },
      prompt: "  hello  ",
    },
    {
      getPricing: pricing,
      isEnabled: () => true,
      createDecider:
        () =>
        async ({ state, options }) => {
          assert.equal(state, "hello");
          assert.match(options["gpt-4o"], /^Detailed answers; catalog \$10 per 1M uncached input tokens/);
          return {
            ok: true,
            choice: "gpt-4o",
            confidence: 1,
            probabilities: { "gpt-4o": 1, "gpt-4o-mini": 0 },
            latencyMs: 0,
          };
        },
    }
  );
  assert.match(result.generated["gpt-4o"], /cost rank 2 of 2/);
  assert.deepEqual(result.test, {
    status: "selected",
    choice: "gpt-4o",
    confidence: 1,
    probabilities: { "gpt-4o": 1, "gpt-4o-mini": 0 },
    usage: undefined,
    latencyMs: 0,
  });
});

test("native preview classifies a direct implementation goal before architecture nouns", async () => {
  let instructions = "";
  const result = await buildDecisionPreview(
    {
      models,
      decision: { decider: "systemone", phaseAware: true },
      prompt: "Implementa la arquitectura y verifica las pruebas",
      scenario: { estimatedInputTokens: 1000, requiresTools: false },
    },
    {
      getPricing: pricing,
      isEnabled: () => true,
      contextLimit: () => 100000,
      createDecider: () => async (request) => {
        instructions = request.instructions ?? "";
        return {
          ok: true,
          choice: "gpt-4o",
          confidence: 0.8,
          probabilities: { "gpt-4o": 0.8, "gpt-4o-mini": 0.2 },
          latencyMs: 1,
        };
      },
    }
  );
  assert.equal(result.simulation?.taskPhase, "implementation");
  assert.match(instructions, /Current local task phase: implementation/);
});

test("native preview does not exclude a candidate on an approximate context estimate", async () => {
  let options: Record<string, string> = {};
  const result = await buildDecisionPreview(
    {
      models,
      decision: { decider: "systemone", decisionOnlyModels: ["gpt-4o"] },
      prompt: "Audit complex engineering",
      scenario: { estimatedInputTokens: 120000, requiresTools: false },
    },
    {
      getPricing: pricing,
      isEnabled: () => true,
      contextLimit: (model) => model.endsWith("gpt-4o") ? 100000 : 200000,
      createDecider: () => async (request) => {
        options = request.options;
        return {
          ok: true, choice: "gpt-4o", confidence: 0.4,
          probabilities: { "gpt-4o": 0.51, "gpt-4o-mini": 0.49 }, latencyMs: 1,
        };
      },
    }
  );
  assert.deepEqual(new Set(result.menu), new Set(["gpt-4o", "gpt-4o-mini"]));
  const strategic = result.simulation?.candidates.find((c) => c.model === "gpt-4o");
  assert.equal(strategic?.contextAdvisory, "may_require_compaction");
  assert.ok(!strategic?.excluded.includes("context"));
  assert.match(options["gpt-4o"], /may require context compaction/);
  assert.equal(result.test?.choice, "gpt-4o");
});


test("configured model inventory is independent of menu limit and duplicate steps", async () => {
  const input = ["openai/gpt-4o-mini", "openai/gpt-4o", "openai/gpt-4o-mini", "anthropic/claude-3"];
  const result = await buildDecisionPreview(
    { models: input, decision: { decider: "systemone", maxCandidates: 2 } },
    { getPricing: pricing }
  );
  assert.deepEqual(result.configuredModels, ["gpt-4o-mini", "gpt-4o", "claude-3"]);
  assert.deepEqual(result.menu, ["gpt-4o-mini", "gpt-4o"]);
  const removed = await buildDecisionPreview({ models: input.slice(-1) }, { getPricing: pricing });
  assert.deepEqual(removed.configuredModels, ["claude-3"]);
  const empty = await buildDecisionPreview({ models: [] }, { getPricing: async () => {
    assert.fail("empty preview must not look up prices");
  } });
  assert.deepEqual(empty.configuredModels, []);
  assert.deepEqual(empty.menu, []);
});
