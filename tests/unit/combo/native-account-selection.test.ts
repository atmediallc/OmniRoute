import test from "node:test";
import assert from "node:assert/strict";
import { selectNativeChoiceAccount } from "../../../open-sse/services/decision/nativeAccountSelection.ts";
import type { ProviderCandidate } from "../../../open-sse/services/autoCombo/scoring.ts";
import type { RouterStrategy, RoutingDecision } from "../../../open-sse/services/autoCombo/routerStrategy.ts";

const routes = [
  { provider: "p", model: "advanced", connectionId: "a" },
  { provider: "q", model: "advanced", connectionId: "b" },
] as ProviderCandidate[];
const context = { taskType: "coding" } as const;
const decision = (route: Pick<ProviderCandidate, "provider" | "model" | "connectionId">): RoutingDecision => ({
  ...route, strategy: "rules", reason: "account score", candidatesConsidered: 2, finalScore: 0.9,
});
const scorer = (select: RouterStrategy["select"]): RouterStrategy => ({ name: "rules", description: "test", select });

test("valid local scoring selects an eligible account of the accepted model", () => {
  const picked = selectNativeChoiceAccount(routes, context, scorer((pool) => decision(pool[1])));
  assert.equal(picked.connectionId, "b");
  assert.equal(picked.model, "advanced");
});

test("local score failure cannot substitute a different model or unauthorized account", () => {
  for (const select of [
    () => { throw new Error("PRIVATE_FAILURE"); },
    () => decision({ provider: "p", model: "economy", connectionId: "a" }),
    () => decision({ provider: "q", model: "advanced", connectionId: "outside" }),
    () => ({ ...decision(routes[1]), finalScore: NaN }),
  ]) {
    const picked = selectNativeChoiceAccount(routes, context, scorer(select));
    assert.equal(picked.model, "advanced");
    assert.equal(picked.provider, "p");
    assert.equal(picked.connectionId, "a");
    assert.match(picked.reason, /recovered within accepted model/);
    assert.doesNotMatch(JSON.stringify(picked), /PRIVATE_FAILURE|outside|economy/);
  }
});

test("no eligible route is not repaired by inventing a model or an account", () => {
  assert.throws(() => selectNativeChoiceAccount([], context, scorer(() => {
    assert.fail("must not score an empty route set");
  })), /No eligible route/);
});
