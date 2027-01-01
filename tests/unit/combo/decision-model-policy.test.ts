import test from "node:test";
import assert from "node:assert/strict";
import { runWithDecisionPolicy, authorizeDecisionModel, isDecisionDispatchAllowed, isDecisionFamilyAllowed, isDecisionResolvedDispatchAllowed, restrictDecisionDispatchModels, runWithDecisionTarget } from "../../../open-sse/services/decision/modelPolicy.ts";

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

test("native scope denies unvetted models and resolved aliases, including with no protected models", () => {
  runWithDecisionPolicy(new Set(), () => {
    assert.equal(isDecisionDispatchAllowed("ordinary"), false);
    restrictDecisionDispatchModels(["openai/ordinary", "openai/second"]);
    assert.equal(isDecisionDispatchAllowed("openai/ordinary"), true);
    assert.equal(isDecisionResolvedDispatchAllowed("openai", "ordinary"), true);
    assert.equal(isDecisionResolvedDispatchAllowed("openai", "outside"), false);
    assert.equal(isDecisionFamilyAllowed("second"), false);
    restrictDecisionDispatchModels(["openai/ordinary"]);
    assert.equal(isDecisionResolvedDispatchAllowed("openai", "second"), false);
    restrictDecisionDispatchModels(["openai/ordinary", "openai/second"]);
    assert.equal(isDecisionResolvedDispatchAllowed("openai", "second"), false);
  }, true);
  assert.equal(isDecisionResolvedDispatchAllowed("openai", "outside"), true);
});

test("resolved protected model requires exact authorization even after alias resolution", () => {
  runWithDecisionPolicy(new Set(["premium"]), () => {
    restrictDecisionDispatchModels(["openai/ordinary", "openai/premium"]);
    assert.equal(isDecisionResolvedDispatchAllowed("openai", "premium"), false);
    authorizeDecisionModel("premium");
    assert.equal(isDecisionResolvedDispatchAllowed("openai", "premium"), true);
    assert.equal(isDecisionResolvedDispatchAllowed("openai", "outside"), false);
  }, true);
});

test("concurrent native scopes and nested scopes cannot widen the parent's pool", async () => {
  let resume!: () => void;
  const barrier = new Promise<void>((resolve) => { resume = resolve; });
  await Promise.all([
    runWithDecisionPolicy(new Set(["premium"]), async () => {
      restrictDecisionDispatchModels(["openai/premium"]);
      authorizeDecisionModel("premium");
      await barrier;
      assert.equal(isDecisionResolvedDispatchAllowed("openai", "premium"), true);
      await runWithDecisionPolicy(new Set(), async () => {
        restrictDecisionDispatchModels(["openai/ordinary"]);
        assert.equal(isDecisionResolvedDispatchAllowed("openai", "ordinary"), false);
        assert.equal(isDecisionResolvedDispatchAllowed("openai", "premium"), false);
      }, true);
    }, true),
    runWithDecisionPolicy(new Set(["premium"]), async () => {
      restrictDecisionDispatchModels(["openai/ordinary"]);
      assert.equal(isDecisionResolvedDispatchAllowed("openai", "premium"), false);
      assert.equal(isDecisionResolvedDispatchAllowed("openai", "ordinary"), true);
      resume();
    }, true),
  ]);
});

test("one attempt cannot silently substitute another admitted model; explicit fallbacks remain possible", async () => {
  await runWithDecisionPolicy(new Set(), async () => {
    restrictDecisionDispatchModels(["openai/ordinary", "openai/second"]);
    await runWithDecisionTarget("openai/ordinary", async () => {
      await Promise.resolve();
      assert.equal(isDecisionResolvedDispatchAllowed("openai", "ordinary"), true);
      assert.equal(isDecisionResolvedDispatchAllowed("openai", "second"), false);
      assert.equal(isDecisionDispatchAllowed("openai/second"), false);
    });
    await runWithDecisionTarget("openai/second", async () => {
      assert.equal(isDecisionResolvedDispatchAllowed("openai", "second"), true);
      assert.equal(isDecisionResolvedDispatchAllowed("openai", "ordinary"), false);
    });
  }, true);
  await runWithDecisionTarget("openai/ordinary", async () => {
    assert.equal(isDecisionResolvedDispatchAllowed("openai", "second"), true);
  });
});
