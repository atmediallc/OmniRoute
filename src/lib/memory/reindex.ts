/**
 * Memory reindex — batch vector generation for memories with needs_reindex=1.
 * Used by POST /api/memory/reindex (F6).
 */

import {
  getMemoryReindexQueue,
  countMemoryReindexPending,
  markMemoryNeedsReindex,
} from "@/lib/db/memoryVec";
import { resolveEmbeddingSource, embed, withMeasuredDimensions } from "./embedding";
import type { EmbeddingResolution } from "./embedding/types";
import { getVectorStore } from "./vectorStore";
import { getMemorySettings } from "./settings";
import { checkQdrantHealth, getQdrantConfig, sameQdrantIndex, type QdrantConfig } from "./qdrant";
import { readMemoryForIndex, syncMemoryToQdrant } from "./store";
import { withMemoryIndexLock } from "./indexOperations";
import { logger } from "../../../open-sse/utils/logger.ts";
import { sanitizeErrorMessage } from "../../../open-sse/utils/error.ts";

const log = logger("MEMORY_REINDEX");

type ReindexItem = { id: string; content: string; key: string };
type MemorySettings = Awaited<ReturnType<typeof getMemorySettings>>;
type VectorStore = NonNullable<ReturnType<typeof getVectorStore>>;

function errMsg(err: unknown): string {
  return sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
}

/**
 * Nothing but a returned embedding can supply the vector width for a source the
 * registry does not describe. Spend one embed to measure it and reuse that
 * vector rather than paying for it twice (#12154).
 */
async function measureUnknownWidth(
  resolution: EmbeddingResolution,
  probeItem: ReindexItem | undefined,
  settings: MemorySettings
): Promise<{ effective: EmbeddingResolution; probed: Map<string, Float32Array> }> {
  const probed = new Map<string, Float32Array>();
  if (!probeItem) {
    return { effective: resolution, probed };
  }
  const probe = await embed(probeItem.content, settings);
  if (!("vector" in probe)) {
    return { effective: resolution, probed };
  }
  probed.set(probeItem.id, probe.vector);
  return {
    effective: withMeasuredDimensions(resolution, probe.vector.length),
    probed,
  };
}

/**
 * ensureReady() returns `{ ready: false }` (without throwing) when dimensions
 * are still unknown — abort so we don't burn embed credits upserting into a
 * missing `vec_memories` table (#8074).
 */
async function ensureReindexStoreReady(
  vec: VectorStore,
  effective: EmbeddingResolution,
  resolution: EmbeddingResolution,
  pending: number
): Promise<boolean> {
  try {
    const ready = await vec.ensureReady(effective);
    if (ready.ready) return true;
    log.warn("memory.reindex.ensure_ready.skipped", {
      reason: ready.reason,
      pending,
      model: resolution.model,
      dimensions: resolution.dimensions,
    });
    return false;
  } catch (err: unknown) {
    log.warn("memory.reindex.ensure_ready.fail", { error: errMsg(err) });
    return false;
  }
}

async function reindexOneItem(
  item: ReindexItem,
  settings: MemorySettings,
  vec: VectorStore | null,
  probed: Map<string, Float32Array>,
  qdrant: QdrantConfig
): Promise<"processed" | "error" | "deleted"> {
  return withMemoryIndexLock(item.id, async () => {
    try {
      const memory = readMemoryForIndex(item.id);
      if (!memory) return "deleted";
      if (vec) {
        const reusable = memory.content === item.content ? probed.get(item.id) : undefined;
        const embeddingResult = reusable ? { vector: reusable } : await embed(memory.content, settings);
        if (!("vector" in embeddingResult)) {
          log.warn("memory.reindex.embed.fail", {
            id: item.id, reason: embeddingResult.reason,
            message: sanitizeErrorMessage(embeddingResult.message),
          });
          return "error";
        }
        await vec.upsertVector(item.id, embeddingResult.vector);
      }
      if (qdrant.enabled && !(await syncMemoryToQdrant(memory, qdrant))) return "error";
      if (!sameQdrantIndex(qdrant, await getQdrantConfig())) return "error";
      markMemoryNeedsReindex(item.id, false);
      return "processed";
    } catch (err: unknown) {
      log.warn("memory.reindex.item.fail", { id: item.id, error: errMsg(err) });
      return "error";
    }
  });
}

/**
 * Process up to `limit` memories that are marked needs_reindex=1.
 * Generates embeddings for available local and configured Qdrant indexes.
 * Errors on individual items are caught and counted — they do NOT abort the batch.
 *
 * @returns { processed: number; errors: number }
 */
export async function runReindexBatch(limit = 100): Promise<{ processed: number; errors: number }> {
  const queue = getMemoryReindexQueue(limit);

  if (queue.length === 0) {
    return { processed: 0, errors: 0 };
  }

  const settings = await getMemorySettings();
  const resolution = resolveEmbeddingSource(settings);

  const qdrant = await getQdrantConfig();
  if (qdrant.enabled) {
    const health = await checkQdrantHealth({ config: qdrant });
    if (!health.ok) {
      log.warn("memory.reindex.qdrant.unavailable", { error: sanitizeErrorMessage(health.error ?? "unknown") });
      return { processed: 0, errors: queue.length };
    }
  }

  const vec = resolution.source ? getVectorStore() : null;
  const probed = new Map<string, Float32Array>();
  if (vec) {
    const probeItem = resolution.dimensions === null ? queue[0] : undefined;
    const measured = await measureUnknownWidth(resolution, probeItem, settings);
    if (!(await ensureReindexStoreReady(vec, measured.effective, resolution, queue.length))) {
      return { processed: 0, errors: 0 };
    }
    for (const [id, vector] of measured.probed) probed.set(id, vector);
  }
  if (!vec && !qdrant.enabled) {
    log.warn("memory.reindex.no_vector_store", { pending: queue.length, reason: resolution.reason });
    return { processed: 0, errors: 0 };
  }

  let processed = 0;
  let errors = 0;

  for (const item of queue) {
    const outcome = await reindexOneItem(item, settings, vec, probed, qdrant);
    if (outcome === "processed") processed++;
    else if (outcome === "error") errors++;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  log.info("memory.reindex.batch.complete", { processed, errors, batchSize: queue.length });

  return { processed, errors };
}

/**
 * Returns the number of memories currently pending reindex.
 */
export function getReindexPending(): number {
  return countMemoryReindexPending();
}
