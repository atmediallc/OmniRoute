import assert from "node:assert/strict";
import test from "node:test";
import { buildDecisionMenu, describeDecisionMenu, extractDecisionUserText } from "../../../open-sse/services/decision/menu.ts";
import { resolvePoolCosts } from "../../../open-sse/services/combo/candidateCost.ts";

test("menu construction stops reading candidates at the distinct model cap", () => {
  const pool = Array.from({ length: 50 }, (_, i) => ({ model: `m${i}` }));
  pool.push({ get model(): string { throw new Error("unneeded candidate"); } });
  assert.equal(buildDecisionMenu(pool).length, 50);
});

test("native evidence aggregates large account pools without argument spread or hidden model costs", () => {
  const pool = Array.from({ length: 150_000 }, (_, i) => ({ provider: "p", model: "m", costPer1MTokens: i ? 2 : 0, priceKnown: i !== 0, quotaObserved: true, quotaRemaining: i % 101, p95LatencyMs: i + 1, latencyAssumed: i === 0 }));
  assert.equal(describeDecisionMenu(["m"], pool, { "p/m": "Coding" }, {}).m, "Coding; role: Standard; estimated cost $2 per 1M tokens; observed quota: 100% best known account; measured latency: 2 ms best known route");
});

test("bounded multipart user text matches trimmed prefix, including interior whitespace", () => {
  const pieces = ["  ", " first ", " ".repeat(10_000), "last", "  "];
  const input = (texts: string[]) => ({ messages: [{ role: "user", content: texts.map(text => ({ type: "text", text })) }] });
  for (const texts of [pieces, pieces.slice(0, 3), [" ", "\n", "x"], ["x".repeat(10_000)], [" ", " "]]) {
    assert.equal(extractDecisionUserText(input(texts)), texts.filter(Boolean).join("\n").trim().slice(0, 8000) || null);
  }
});

test("namespaced pricing fallbacks share one lookup within a request but not across requests", async () => {
  const calls = new Map<string, number>();
  const lookup = async (_provider: string, model: string) => {
    calls.set(model, (calls.get(model) ?? 0) + 1);
    return model === "m" ? { input: 3, output: 3 } : null;
  };
  const items = ["a/m", "b/m", "m"].map(model => ({ provider: "p", model }));
  const known = new Set<string>();
  const result = await resolvePoolCosts(items, lookup, known);
  assert.deepEqual([...result.values()], [3, 3, 3]);
  assert.equal(known.size, 3);
  assert.equal(calls.get("m"), 1);
  await resolvePoolCosts(items, lookup);
  assert.equal(calls.get("m"), 2);
});
