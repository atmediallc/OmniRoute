import assert from "node:assert/strict";
import test from "node:test";
import * as routing from "../../src/lib/combos/intelligentRouting.ts";
import { parseAutoConfig } from "../../open-sse/services/combo/autoConfig.ts";
import { calculateAutoResetWindowAffinity } from "../../open-sse/services/combo/quotaScoring.ts";
import { calculateFactors, calculateScore } from "../../open-sse/services/autoCombo/scoring.ts";

const patchConfig = routing.applyIntelligentRoutingConfigPatch;

test("editing reset weight switches off ship-fast and activates the saved distribution", () => {
  const saved = {
    modePack: "ship-fast",
    weights: { quota: 0.25, resetWindowAffinity: 0.15 },
    resetWindowWindows: ["weekly"],
  };
  const next = patchConfig(saved, { weights: { resetWindowAffinity: 0.3 } });
  assert.equal(next.modePack, "custom");
  assert.equal(next.weights.quota, 0.25);
  assert.equal(next.weights.resetWindowAffinity, 0.3);
  assert.deepEqual(next.resetWindowWindows, ["weekly"]);
  assert.equal(saved.modePack, "ship-fast");
  assert.deepEqual(saved.weights, { quota: 0.25, resetWindowAffinity: 0.15 });
  const cfg = parseAutoConfig({ name: "test", config: next }, []);
  assert.ok(cfg.weights.resetWindowAffinity > 0);
});

test("unrelated edits preserve the preset and choosing a preset remains explicit", () => {
  const saved = { modePack: "ship-fast", weights: { resetWindowAffinity: 0.3 } };
  assert.equal(patchConfig(saved, { explorationRate: 0.02 }).modePack, "ship-fast");
  const next = patchConfig({ ...saved, modePack: "custom" }, { modePack: "ship-fast" });
  assert.equal(next.modePack, "ship-fast");
  assert.equal(parseAutoConfig({ name: "test", config: next }, []).weights.resetWindowAffinity, 0);
});

test("edited reset weight favors a near weekly reset despite a nearer competing session reset", () => {
  const next = patchConfig(
    { modePack: "ship-fast" },
    {
      weights: {
        ...Object.fromEntries(Object.keys(routing.DEFAULT_INTELLIGENT_WEIGHTS).map((k) => [k, 0])),
        resetWindowAffinity: 1,
      },
    }
  );
  const cfg = parseAutoConfig({ name: "test", config: next }, []);
  const now = Date.now();
  const quota = (weeklyMinutes: number, sessionMinutes: number) => ({
    window7d: { percentUsed: 0.5, resetAt: new Date(now + weeklyMinutes * 60000).toISOString() },
    window5h: { percentUsed: 0.1, resetAt: new Date(now + sessionMinutes * 60000).toISOString() },
  });
  const candidate = (weeklyMinutes: number, sessionMinutes: number) => ({
    provider: "codex",
    model: "test",
    quotaRemaining: 50,
    quotaTotal: 100,
    circuitBreakerState: "CLOSED" as const,
    costPer1MTokens: 1,
    p95LatencyMs: 100,
    latencyStdDev: 10,
    errorRate: 0,
    resetWindowAffinity: calculateAutoResetWindowAffinity(
      quota(weeklyMinutes, sessionMinutes),
      cfg.resetWindowConfig
    ),
  });
  const pool = [candidate(17, 299), candidate(6 * 1440, 1)];
  const scores = pool.map((c) =>
    calculateScore(
      calculateFactors(c, pool, "default", () => 0.5),
      cfg.weights
    )
  );
  assert.ok(scores[0] > scores[1], "weekly reset must contribute to actual auto scoring");
});

test("auto reset affinity weights weekly 65 percent and session 35 percent", async () => {
  const scoring = await import("../../open-sse/services/combo/quotaScoring.ts");
  const fn = Reflect.get(scoring, "calculateAutoResetWindowAffinity");
  assert.equal(typeof fn, "function");
  const now = Date.now();
  const q = (weekly: number, session: number) => ({
    window7d: { percentUsed: 0.2, resetAt: new Date(now + weekly).toISOString() },
    window5h: { percentUsed: 0.2, resetAt: new Date(now + session).toISOString() },
  });
  const week = 7 * 24 * 3600000,
    session = 5 * 3600000;
  assert.ok(Math.abs(fn(q(0, session), undefined, now) - 0.65) < 0.00001);
  assert.ok(Math.abs(fn(q(week, 0), undefined, now) - 0.35) < 0.00001);
  assert.equal(
    fn(
      q(week, 0),
      { windows: ["weekly"], tieBandMs: 0, quotaCacheTtlMs: 0, quotaCacheMaxStaleMs: 0 },
      now
    ),
    0
  );
  assert.equal(
    fn({ window7d: { percentUsed: 0.2, resetAt: new Date(now).toISOString() } }, undefined, now),
    1
  );
  assert.equal(fn({ limitReached: true }, undefined, now), 0);
});

test("coding preset displays actual weights and custom edits retain a 100 percent total", () => {
  const saved = { modePack: "agentic-coding", weights: { quality: 0.9 } };
  const current = routing.normalizeIntelligentRoutingConfig(saved);
  assert.equal(current.weights.quality, 0.1);
  assert.equal(current.weights.costInv, 0.2);
  const next = patchConfig(saved, { weights: routing.setCodingWeight(current.weights, "quality", 0.35, current.modePack) });
  assert.equal(next.modePack, "agentic-coding-custom");
  assert.equal(next.weights.quality, 0.35);
  assert.ok(Math.abs(Object.values(next.weights).reduce((a,b) => a+b, 0) - 1) < 1e-9);
  assert.ok(Math.abs(parseAutoConfig({ name: "test", config: next }, []).weights.quality! - 0.35) < 1e-9);
  const reset = patchConfig(next, { modePack: "agentic-coding" });
  assert.equal(reset.weights.quality, 0.1);
  assert.equal(patchConfig(next, { explorationRate: 0 }).modePack, "agentic-coding-custom");
});
test("quality-cost presets keep custom edits active in the runtime", () => {
  const initial = { modePack: "quality-cost-balanced" };
  const current = routing.normalizeIntelligentRoutingConfig(initial);
  assert.equal(current.weights.quality, 0.35);
  const next = patchConfig(initial, { weights: routing.setCodingWeight(current.weights, "costInv", 0.4, current.modePack) });
  assert.equal(next.modePack, "quality-cost-custom");
  assert.ok(Math.abs(parseAutoConfig({ name: "test", config: next }, []).weights.costInv - 0.4) < 1e-9);
});

test("named coding custom profiles inherit the same partial weights in UI and runtime", () => {
  for (const modePack of ["agentic-coding-custom", "quality-cost-custom"]) {
    const config = { modePack, weights: { quality: 0.5 } };
    const ui = routing.normalizeCodingWeights(routing.normalizeIntelligentRoutingConfig(config).weights, modePack);
    const runtime = parseAutoConfig({ name: "test", models: [], config }, []).weights;
    assert.ok(Math.abs(ui.quality - runtime.quality!) <= 0.0001);
    assert.ok(Math.abs(ui.costInv - runtime.costInv) <= 0.0001);
  }
});
test("empty named custom profile falls back to its own preset, not generic weights", () => {
  const modePack = "quality-cost-custom";
  const config = { modePack, weights: Object.fromEntries(Object.keys(routing.DEFAULT_INTELLIGENT_WEIGHTS).map(key => [key, 0])) };
  assert.equal(routing.normalizeIntelligentRoutingConfig(config).weights.quality, 0.35);
  assert.ok(Math.abs(parseAutoConfig({name:"test",models:[],config},[]).weights.quality! - 0.35) < 1e-9);
});
