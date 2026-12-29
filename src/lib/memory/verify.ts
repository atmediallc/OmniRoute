/**
 * Memory extraction pipeline verification
 * Creates a test memory, verifies it can be listed, and cleans up.
 */

import { createMemory, listMemories, deleteMemory } from "./store";
import { MemoryType } from "./types";
import { getQdrantConfig, verifyQdrantPipeline } from "./qdrant";
import { sanitizeErrorMessage } from "../../../open-sse/utils/error.ts";
import { logger } from "../../../open-sse/utils/logger.ts";

const log = logger("MEMORY_VERIFY");

export async function verifyExtractionPipeline(
  apiKeyId: string
): Promise<{ working: boolean; latencyMs: number; error?: string }> {
  const start = Date.now();
  log.info("memory.verify.start", { apiKeyId });

  let createdMemory: { id: string } | null = null;

  try {
    const key = `__extraction_test__:${crypto.randomUUID()}`;
    createdMemory = await createMemory({
      key,
      content: "pipeline verification test",
      type: MemoryType.FACTUAL,
      apiKeyId,
      sessionId: "",
      metadata: {},
      expiresAt: null,
    }, { index: false });

    const result = await listMemories({ apiKeyId, page: 1, limit: 100 });
    const found = result.data.some((m) => m.id === createdMemory?.id);
    if (found) await verifyQdrantPipeline(await getQdrantConfig());

    const latencyMs = Date.now() - start;
    const working = found;

    log.info("memory.verify.complete", { working, latencyMs });

    return { working, latencyMs };
  } catch (err: unknown) {
    const latencyMs = Date.now() - start;
    const error = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));

    log.info("memory.verify.complete", { working: false, latencyMs });

    return { working: false, latencyMs, error };
  } finally {
    if (createdMemory) {
      try {
        await deleteMemory(createdMemory.id, { index: false });
      } catch {
        // Cleanup best-effort — don't mask original error
      }
    }
  }
}
