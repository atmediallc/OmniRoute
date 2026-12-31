import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const dockerfile = readFileSync(new URL("../../../Dockerfile.bun", import.meta.url), "utf8");
const instructions = dockerfile.replace(/\\\n/g, " ");

test("Bun compiles the compression worker from TypeScript for the Bun target", () => {
  const nativeBuild = instructions.indexOf("bun build open-sse/services/compression/compressionWorker.ts");
  const appBuild = instructions.indexOf("bun run --quiet build");
  const copy = instructions.indexOf("COPY --from=builder /app/.build/next/standalone ./");
  assert.ok(appBuild >= 0 && nativeBuild > appBuild && copy > nativeBuild);
  assert.match(instructions, /bun build open-sse\/services\/compression\/compressionWorker\.ts\s+--target=bun --format=esm --packages=external\s+--outfile=\.build\/next\/standalone\/open-sse\/services\/compression\/compressionWorker\.mjs/);
  assert.doesNotMatch(instructions, /RUN mv open-sse\/services\/compression\/compressionWorker\.js/);
});

test("Bun still smoke-tests the worker in the final runtime before publication", () => {
  const removeNative = instructions.indexOf("better_sqlite3.node");
  const smoke = instructions.indexOf('DATA_DIR="$smoke_dir" bun /tmp/smoke-compression-worker.mjs');
  assert.ok(removeNative >= 0 && smoke > removeNative);
  assert.match(instructions, /bun \/tmp\/smoke-compression-worker\.mjs\s+\/app\/open-sse\/services\/compression\/compressionWorker\.mjs\s+&& rm/);
});
