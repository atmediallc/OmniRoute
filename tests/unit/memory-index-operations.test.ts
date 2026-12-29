import test from "node:test";
import assert from "node:assert/strict";
import { withMemoryIndexLock } from "../../src/lib/memory/indexOperations.ts";

test("delete waits for prior write and later writes cannot overtake delete", async () => {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const write = withMemoryIndexLock("one", async () => {
    events.push("write-start");
    await gate;
    events.push("write-end");
  });
  const deletion = withMemoryIndexLock("one", async () => { events.push("delete"); });
  const next = withMemoryIndexLock("one", async () => { events.push("next"); });
  await withMemoryIndexLock("two", async () => { events.push("other-id"); });
  assert.deepEqual(events, ["write-start", "other-id"]);
  release();
  await Promise.all([write, deletion, next]);
  assert.deepEqual(events, ["write-start", "other-id", "write-end", "delete", "next"]);
});

test("a failed write never prevents a later cleanup", async () => {
  const failed = withMemoryIndexLock("failure", async () => { throw new Error("failure"); });
  const cleanup = withMemoryIndexLock("failure", async () => "deleted");
  await assert.rejects(failed, /failure/);
  assert.equal(await cleanup, "deleted");
});
