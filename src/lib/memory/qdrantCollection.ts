/** Validate the selected dense-vector configuration before any point operation. */
export type QdrantCollectionMetadata =
  | { exists: false }
  | { exists: true; vectorSize: number; vectorName: string | null };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function positiveWidth(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parseCollectionMetadata(value: unknown): QdrantCollectionMetadata | null {
  const params = record(record(record(record(value).result).config).params);
  const vectors = record(params.vectors);
  if (positiveWidth(vectors.size)) {
    return { exists: true, vectorSize: vectors.size, vectorName: null };
  }
  // Preserve the existing first-named-vector selection; never silently switch
  // to a different vector space merely because its width happens to match.
  const vectorName = Object.keys(vectors)[0];
  const vectorSize = record(vectors[vectorName]).size;
  if (!vectorName || !positiveWidth(vectorSize)) return null;
  return { exists: true, vectorSize, vectorName };
}

export function assertCollectionWidth(
  metadata: QdrantCollectionMetadata | null,
  actualWidth: number
): string | null {
  if (!positiveWidth(actualWidth)) throw new Error("Invalid embedding vector dimension");
  if (!metadata?.exists) throw new Error("Qdrant collection vector metadata unavailable");
  if (metadata.vectorSize !== actualWidth) {
    throw new Error(
      `Qdrant vector dimension mismatch: collection expects ${metadata.vectorSize}, embedding produces ${actualWidth}. Select a compatible embedding model or a new collection and reindex. Existing data was not changed.`
    );
  }
  return metadata.vectorName;
}
