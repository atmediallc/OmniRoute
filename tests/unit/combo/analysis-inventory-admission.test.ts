import test from "node:test";
import assert from "node:assert/strict";
import { activeAnalysisConnections, admitAnalysisConnections } from "../../../open-sse/services/decision/analysisInventoryAdmission.ts";

test("malformed, duplicate, inactive, foreign and denied inventory accounts are removed", () => {
  const rows = [null, 42, "bad", [], { id: "a", provider: "p" }, { id: "a", provider: "p" },
    { id: "b", provider: "p", isActive: false }, { id: "c", provider: "q" }, { id: "d", provider: "p" }];
  assert.deepEqual(activeAnalysisConnections(rows, "p", new Set(["a", "b", "c"])).map((r) => r.id), ["a"]);
  assert.deepEqual(activeAnalysisConnections(rows, "p", null).map((r) => r.id), ["a", "d"]);
});

test("free-only and account-local catalog restrictions cannot be widened by a provider union", () => {
  const connections = ["a", "b", "c", "d", "e"].map((id) => ({ id, provider: "p" }));
  const refs = [{ id: "a", freeOnly: true }, { id: "b", freeOnly: false },
    { id: "c", freeOnly: false }, { id: "d", freeOnly: true }];
  const admitted = { a: [{ id: "free" }], b: [{ id: "paid" }], d: [] };
  assert.deepEqual(admitAnalysisConnections(connections, refs, admitted, "paid").map((r) => r.id), ["b", "c"]);
  assert.deepEqual(admitAnalysisConnections(connections, refs, admitted, "free").map((r) => r.id), ["a", "c"]);
  assert.deepEqual(admitAnalysisConnections(connections, [], admitted, "paid"), []);
});
