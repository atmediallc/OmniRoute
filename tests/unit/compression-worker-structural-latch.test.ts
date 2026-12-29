import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { CompressionWorkerPool } from "../../open-sse/services/compression/compressionWorkerPool.ts";

class FakeWorker extends EventEmitter {
  postMessage(_job: unknown) {}
  ref() {}
  unref() {}
  async terminate() { return 0; }
}

function nonRetryable(error: unknown): boolean {
  return (error as { retryInProcess?: boolean }).retryInProcess === false;
}

test("asynchronous module-load faults drain queued jobs and latch an unavailable pool", async () => {
  for (const error of [
    Object.assign(new Error("Cannot find module"), { code: "MODULE_NOT_FOUND" }),
    new SyntaxError("Cannot use import statement with CommonJS-only features"),
  ]) {
    const worker = new FakeWorker();
    let spawned = 0;
    const pool = new CompressionWorkerPool({
      size: 1,
      workerFactory: () => { spawned++; return worker as never; },
    });
    try {
      const first = assert.rejects(pool.run({ messages: [] }, "lite"), nonRetryable);
      const queued = assert.rejects(pool.run({ messages: [] }, "lite"), nonRetryable);
      worker.emit("error", error);
      await Promise.all([first, queued]);
      for (let i = 0; i < 4; i++) {
        await assert.rejects(pool.run({ messages: [] }, "lite"), nonRetryable);
      }
      assert.equal(spawned, 1);
    } finally {
      await pool.close();
    }
  }
});

test("synchronous missing worker latches once without main-thread retry", async () => {
  let spawned = 0;
  const pool = new CompressionWorkerPool({
    workerFactory: () => {
      spawned++;
      throw Object.assign(new Error("worker module unavailable"), { code: "ERR_MODULE_NOT_FOUND" });
    },
  });
  try {
    await assert.rejects(pool.run({ messages: [] }, "lite"), nonRetryable);
    await assert.rejects(pool.run({ messages: [] }, "lite"), nonRetryable);
    assert.equal(spawned, 1);
  } finally {
    await pool.close();
  }
});
