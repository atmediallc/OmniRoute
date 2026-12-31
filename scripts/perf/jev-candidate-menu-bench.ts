/** Offline microbenchmark, not end-to-end routing or model quality. */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { selectNativeMenu } from "../../open-sse/services/decision/candidateMenu.ts";

type Selector = typeof selectNativeMenu;
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--baseline")) {
  throw new Error("Usage: bench:jev-menu [--baseline /path/to/candidateMenu.ts]");
}
const baseline: Selector | undefined = args[1]
  ? (await import(pathToFileURL(resolve(args[1])).href)).selectNativeMenu : undefined;
if (args[1] && typeof baseline !== "function") throw new Error("Invalid baseline selector");
const samples = 21;
const batch = 1500;
let checksum = 0;
const results = [];
for (const [models, accounts, limit] of [[8, 2, 50], [50, 4, 50], [120, 4, 8], [200, 4, 50]]) {
  const pool = Array.from({ length: models * accounts }, (_, index) => {
    const model = index % models;
    return { model: `model-${model}`, provider: `provider-${index % 9}`,
      pricingSource: model % 7 ? "catalog" as const : "unknown" as const,
      costPer1MTokens: model % 7 ? model % 19 : 0 };
  });
  const preferences = { economyModel: `model-${models - 1}`, strategicModel: `model-${models - 2}`,
    modelRoles: { "model-2": "advanced", "model-3": "research", "model-4": "specialist" } };
  const variants = baseline ? [["baseline", baseline], ["current", selectNativeMenu]] as const
    : [["current", selectNativeMenu]] as const;
  const timings = new Map<string, number[]>();
  const selected = new Set(pool.map(item => item.model));
  for (const [name, fn] of variants) {
    const output = fn(pool, limit, preferences);
    assert.equal(output.length, Math.min(models, limit));
    assert.equal(new Set(output).size, output.length);
    assert.ok(output.every(id => selected.has(id)));
    assert.ok(output.includes(preferences.economyModel) && output.includes(preferences.strategicModel));
    for (let i = 0; i < 3000; i++) checksum += fn(pool, limit, preferences).length;
    timings.set(name, []);
  }
  for (let sample = 0; sample < samples; sample++) {
    const order = sample % 2 ? [...variants].reverse() : variants;
    for (const [name, fn] of order) {
      const start = performance.now();
      for (let i = 0; i < batch; i++) checksum += fn(pool, limit, preferences).length;
      timings.get(name)!.push((performance.now() - start) * 1000 / batch);
    }
  }
  for (const [variant, values] of timings) {
    values.sort((a, b) => a - b);
    const p = (q: number) => Number(values[Math.ceil(q * values.length) - 1].toFixed(3));
    results.push({ models, accounts, limit, variant, p50UsPerOp: p(0.5), p95UsPerOp: p(0.95), p99UsPerOp: p(0.99) });
  }
}
console.log(JSON.stringify({ runtime: process.version, samples, batch, checksum,
  metric: "percentiles of batch-average microseconds per operation; not request latency",
  results }, null, 2));
