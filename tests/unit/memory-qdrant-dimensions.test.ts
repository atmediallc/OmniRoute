import test from "node:test";
import assert from "node:assert/strict";
import { assertCollectionWidth, parseCollectionMetadata } from "../../src/lib/memory/qdrantCollection.ts";

function metadata(vectors: unknown) {
  return parseCollectionMetadata({ result: { config: { params: { vectors } } } });
}

test("1536 collection rejects 3072 embedding before point operations", () => {
  assert.throws(() => assertCollectionWidth(metadata({ size: 1536 }), 3072), /expects 1536, embedding produces 3072/);
  assert.equal(assertCollectionWidth(metadata({ size: 3072 }), 3072), null);
});

test("named vector remains in the selected vector space", () => {
  const named = metadata({ text: { size: 1536 }, image: { size: 3072 } });
  assert.equal(assertCollectionWidth(named, 1536), "text");
  assert.throws(() => assertCollectionWidth(named, 3072), /dimension mismatch/);
});

test("missing and malformed metadata fail closed", () => {
  for (const value of [null, [], {}, { size: 0 }, { size: "1536" }, { size: 1.5 }]) {
    assert.equal(metadata(value), null);
    assert.throws(() => assertCollectionWidth(metadata(value), 1536));
  }
  assert.throws(() => assertCollectionWidth({ exists: false }, 1536));
});
