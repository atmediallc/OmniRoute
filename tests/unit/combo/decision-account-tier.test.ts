import assert from "node:assert/strict";
import test from "node:test";
import { firstAccountPreferenceTierByModel } from "../../../open-sse/services/combo/accountPreferences.ts";

test("preferred accounts cannot suppress a different eligible model", () => {
  const pool = [
    { model: "cheap", connectionId: "a" },
    { model: "cheap", connectionId: "b" },
    { model: "premium", connectionId: "c" },
    { model: "excluded", connectionId: "d" },
  ];
  assert.deepEqual(firstAccountPreferenceTierByModel(pool, { a: "preferred", d: "excluded" }).map(x => x.connectionId), ["a", "c"]);
  assert.deepEqual(firstAccountPreferenceTierByModel(pool, {}).map(x => x.connectionId), ["a", "b", "c", "d"]);
});
