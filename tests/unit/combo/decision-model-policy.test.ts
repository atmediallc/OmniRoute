import test from "node:test";
import assert from "node:assert/strict";
import { runWithDecisionPolicy, authorizeDecisionModel, isDecisionDispatchAllowed, isDecisionFamilyAllowed } from "../../../open-sse/services/decision/modelPolicy.ts";

test("Decision only is scoped, deny by default, and never permits family recovery", async () => {
  await runWithDecisionPolicy(new Set(["premium"]), async () => {
    assert.equal(isDecisionDispatchAllowed("premium"), false);
    assert.equal(isDecisionDispatchAllowed("ordinary"), true);
    authorizeDecisionModel("premium");
    assert.equal(isDecisionDispatchAllowed("premium"), true);
    assert.equal(isDecisionFamilyAllowed("premium"), false);
    await runWithDecisionPolicy(new Set(["other"]), async () => {
      assert.equal(isDecisionDispatchAllowed("other"), false);
      assert.equal(isDecisionDispatchAllowed("premium"), true);
    });
  });
  assert.equal(isDecisionDispatchAllowed("premium"), true);
});
