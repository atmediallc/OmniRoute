import assert from "node:assert/strict";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";

const entry = process.argv[2];
if (!entry) throw new Error("Usage: smoke-compression-worker.mjs <worker path>");

const worker = new Worker(resolve(entry), { execArgv: [] });
let timer;
try {
  const result = await new Promise((resolveResult, reject) => {
    timer = setTimeout(() => reject(new Error("Compression worker smoke timed out")), 30_000);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`Compression worker exited before reply (${code})`)));
    worker.on("message", (message) => {
      if (message.id !== 1) return;
      if (message.type === "error") reject(new Error(message.error));
      if (message.type === "result") resolveResult(message.result);
    });
    worker.postMessage({
      id: 1,
      mode: "estimateTokens",
      body: [{ role: "user", content: "Verify the packaged compression worker." }],
    });
  });
  assert.ok(Number.isFinite(result?.tokens) && result.tokens > 0, "worker must return a positive estimate");
  console.log("Packaged compression worker smoke: OK");
} finally {
  clearTimeout(timer);
  await worker.terminate();
}
