import test from "node:test";
import assert from "node:assert/strict";
import { evaluateSystemOneChoice } from "../../../open-sse/services/typesafe/systemOne.ts";
import { resolvePoolCosts } from "../../../open-sse/services/combo/candidateCost.ts";

test("native six-model selection sends one Choice in one request", async () => {
  const criteria = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [`model-${i}`, `Candidate ${i}`])
  );
  const probabilities = Object.fromEntries(
    Object.keys(criteria).map((id, i) => [id, i === 0 ? 1 : 0])
  );
  let calls = 0;
  const result = await evaluateSystemOneChoice({
    apiKey: "test",
    state: "Corrige un comentario",
    criteria,
    fetchImpl: async (_url, init) => {
      calls++;
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.questions, {
        route: {
          type: "choice",
          instructions:
            "Which of these configured models is the most appropriate for this request?",
          criteria,
        },
      });
      return Response.json({
        answers: { route: { type: "choice", choice: "model-0", probabilities, confidence: 0.98 } },
      });
    },
  });
  assert.equal(calls, 1);
  assert.ok(result.ok);
});

test("unknown catalog prices are not reported as free or known", async () => {
  const profiles = new Map<
    string,
    import("../../../open-sse/services/combo/candidateCost.ts").TokenPricing
  >();
  const costs = await resolvePoolCosts(
    [
      { provider: "p", model: "cheap" },
      { provider: "p", model: "unknown" },
    ],
    async (_p, m) => (m === "cheap" ? { input: 1, output: 4, cached: 0.2 } : null),
    profiles
  );
  assert.equal(profiles.has("p/unknown"), false);
  assert.equal(profiles.has("p/cheap"), true);
  assert.equal(costs.get("p/unknown"), costs.get("p/cheap"));
});

test("invalid numeric price shapes are not treated as zero", async () => {
  for (const input of [[], {}, " ", true, null]) {
    const profiles = new Map();
    await resolvePoolCosts(
      [{ provider: "p", model: "m" }],
      async () => ({ input, output: 1 }),
      profiles
    );
    assert.equal(profiles.size, 0);
  }
});
