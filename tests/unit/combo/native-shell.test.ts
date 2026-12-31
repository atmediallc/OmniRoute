import test from "node:test";
import assert from "node:assert/strict";
import { nativeArgvCommand, splitNativeShellList } from "../../../open-sse/services/decision/nativeShell.ts";

test("quoted punctuation remains literal, not shell syntax", () => {
  const command = `rg 'type A<T> = { x: string } # $(literal) \`literal\`' src | head -20`;
  assert.deepEqual(splitNativeShellList(command), [command.split(" | ")[0], "head -20"]);
  assert.deepEqual(splitNativeShellList('rg "a > b; c" src'), ['rg "a > b; c" src']);
});

test("literal wrappers, discard redirects and final success guards are bounded", () => {
  assert.deepEqual(splitNativeShellList("/bin/bash -lc 'rg x src | head -10'"), ["rg x src", "head -10"]);
  assert.deepEqual(splitNativeShellList("rg x 2>/dev/null || true"), ["rg x 2>/dev/null"]);
  assert.deepEqual(splitNativeShellList("rg x 2>&1 | head -10"), ["rg x 2>&1", "head -10"]);
  assert.deepEqual(splitNativeShellList("rg 'x || true' src"), ["rg 'x || true' src"]);
});

test("writes, substitutions, control flow and malformed lists remain unknown", () => {
  for (const command of [
    "rg x > result", "rg x >/dev/null/other", "rg x < file", "cat <<EOF", "rg $(unknown)",
    'rg "$(unknown)"', 'rg "`unknown`"', "rg x || arbitrary", "rg x &", "rg x &&", "rg x;;ls",
    "rg 'unterminated", "rg x; (git diff)", "x".repeat(4097), Array(17).fill("rg x").join("; "),
  ]) assert.equal(splitNativeShellList(command), null, command.slice(0, 60));
});

test("argv preserves argument boundaries without inventing pipelines or redirects", () => {
  const command = nativeArgvCommand(["/usr/bin/rg", "x; git push > result", "src"]);
  assert.ok(command);
  assert.deepEqual(splitNativeShellList(command), ["rg 'x; git push > result' src"]);
  assert.equal(nativeArgvCommand(["/bin/bash", "-lc", "git diff"]), "git diff");
  assert.equal(nativeArgvCommand(["rg; git push", "x"]), undefined);
  assert.equal(nativeArgvCommand(["rg", "x".repeat(4096)]), undefined);
});
