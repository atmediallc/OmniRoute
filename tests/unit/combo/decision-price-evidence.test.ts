import assert from "node:assert/strict";
import test from "node:test";
import { resolvePoolCosts } from "../../../open-sse/services/combo/candidateCost.ts";

test("unpriced models retain neutral scorer values without becoming known prices", async () => {
  const known = new Set<string>();
  const costs = await resolvePoolCosts(
    [{ provider: "p", model: "paid" }, { provider: "p", model: "unknown" }, { provider: "p", model: "free" }],
    async (_provider, model) => model === "paid" ? { input: 10, output: 10 } : model === "free" ? { input: 0, output: 0 } : null,
    known
  );
  assert.equal(costs.get("p/unknown"), 5);
  assert.equal(known.has("p/unknown"), false);
  assert.equal(known.has("p/free"), true);
  assert.equal(costs.get("p/free"), 0);
});
