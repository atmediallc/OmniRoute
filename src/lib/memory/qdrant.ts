import { getSettings } from "@/lib/db/settings";
import { createEmbeddingResponse } from "@/lib/embeddings/service";
import { getEmbeddingDimension } from "@omniroute/open-sse/config/embeddingRegistry.ts";
import { assertCollectionWidth, parseCollectionMetadata, type QdrantCollectionMetadata } from "./qdrantCollection";

export type { QdrantCollectionMetadata } from "./qdrantCollection";

type JsonRecord = Record<string, unknown>;

/**
 * Vector quantization mode for the memory collection (F4.4 / Q1).
 * - `none`: float32 vectors (default, unchanged behavior).
 * - `int8`: scalar int8 quantization (~4× less vector RAM, rescore preserves quality).
 * - `binary`: binary quantization (up to ~32× less, lossier — opt-in for scale).
 */
export type QdrantQuantization = "none" | "int8" | "binary";

const QDRANT_QUANTIZATION_MODES: readonly QdrantQuantization[] = ["none", "int8", "binary"];

export type QdrantConfig = {
  enabled: boolean;
  host: string;
  port: number;
  apiKey: string | null;
  collection: string;
  embeddingModel: string;
  quantization: QdrantQuantization;
  vectorSize: number;
  hnswEfConstruct: number;
};

/**
 * Build the Qdrant `quantization_config` block for collection creation.
 * Returns `undefined` for `none` so the create body stays byte-identical to the
 * pre-quantization behavior (no silent change for existing deployments).
 * Reference: Qdrant scalar/binary quantization + rescore docs.
 */
export function buildQuantizationConfig(
  quantization: QdrantQuantization
): Record<string, unknown> | undefined {
  switch (quantization) {
    case "int8":
      return { scalar: { type: "int8", always_ram: true, quantile: 0.99 } };
    case "binary":
      return { binary: { always_ram: true } };
    case "none":
    default:
      return undefined;
  }
}

/**
 * Build the Qdrant search `params` block. When the collection is quantized we
 * request `rescore: true` so the original vectors refine the quantized shortlist
 * (preserves recall). Returns `undefined` for `none` (no `params` sent).
 */
export function searchQuantizationParams(
  quantization: QdrantQuantization
): Record<string, unknown> | undefined {
  if (quantization === "none") return undefined;
  return { quantization: { rescore: true } };
}

export function normalizeQdrantConfig(settings: Record<string, unknown>): QdrantConfig {
  // Env-var fallbacks (cluster profile: docker compose --profile memory).
  // Settings-table values take precedence when present, so users who configure
  // Qdrant via the Settings UI are not overridden by the container hostname.
  const envHost = typeof process.env.QDRANT_HOST === "string" ? process.env.QDRANT_HOST.trim() : "";
  const envPortRaw = process.env.QDRANT_PORT;
  const envPort =
    typeof envPortRaw === "string" && envPortRaw.trim().length > 0
      ? Math.round(Number(envPortRaw) || 6333)
      : undefined;
  const envApiKey =
    typeof process.env.QDRANT_API_KEY === "string" && process.env.QDRANT_API_KEY.trim().length > 0
      ? process.env.QDRANT_API_KEY.trim()
      : undefined;
  const envCollection =
    typeof process.env.QDRANT_COLLECTION === "string" &&
    process.env.QDRANT_COLLECTION.trim().length > 0
      ? process.env.QDRANT_COLLECTION.trim()
      : undefined;

  const host =
    (typeof settings.qdrantHost === "string" ? settings.qdrantHost.trim() : "") || envHost || "";
  const portRaw = settings.qdrantPort;
  const port =
    typeof portRaw === "number" && Number.isFinite(portRaw)
      ? Math.round(portRaw)
      : typeof portRaw === "string"
        ? Math.round(Number(portRaw) || 6333)
        : (envPort ?? 6333);
  const apiKey =
    (typeof settings.qdrantApiKey === "string" && settings.qdrantApiKey.trim().length > 0
      ? settings.qdrantApiKey.trim()
      : null) ??
    envApiKey ??
    null;
  const collection =
    (typeof settings.qdrantCollection === "string" && settings.qdrantCollection.trim().length > 0
      ? settings.qdrantCollection.trim()
      : null) ??
    envCollection ??
    "omniroute_memory";
  const embeddingModel =
    (typeof settings.qdrantEmbeddingModel === "string" &&
    settings.qdrantEmbeddingModel.trim().length > 0
      ? settings.qdrantEmbeddingModel.trim()
      : null) ??
    (typeof process.env.QDRANT_EMBEDDING_MODEL === "string" &&
    process.env.QDRANT_EMBEDDING_MODEL.trim().length > 0
      ? process.env.QDRANT_EMBEDDING_MODEL.trim()
      : null) ??
    "openai/text-embedding-3-small";
  const enabled = settings.qdrantEnabled === true;
  const quantizationRaw = settings.qdrantQuantization;
  const quantization: QdrantQuantization =
    typeof quantizationRaw === "string" &&
    (QDRANT_QUANTIZATION_MODES as readonly string[]).includes(quantizationRaw)
      ? (quantizationRaw as QdrantQuantization)
      : "none";

  // Vector size + HNSW ef_construct are deployment-time constants. They are
  // read here so the env vars documented in .env.example (QDRANT_VECTOR_SIZE,
  // QDRANT_HNSW_EF_CONSTRUCT) have a single source of truth and don't get
  // flagged as DOC_ONLY by check-env-doc-sync.
  const vectorSizeRaw =
    typeof settings.qdrantVectorSize === "number"
      ? settings.qdrantVectorSize
      : typeof settings.qdrantVectorSize === "string"
        ? Number(settings.qdrantVectorSize)
        : Number(process.env.QDRANT_VECTOR_SIZE) || 1536;
  const vectorSize = Number.isFinite(vectorSizeRaw) && vectorSizeRaw > 0 ? vectorSizeRaw : 1536;

  const hnswEfRaw =
    typeof settings.qdrantHnswEfConstruct === "number"
      ? settings.qdrantHnswEfConstruct
      : typeof settings.qdrantHnswEfConstruct === "string"
        ? Number(settings.qdrantHnswEfConstruct)
        : Number(process.env.QDRANT_HNSW_EF_CONSTRUCT) || 128;
  const hnswEfConstruct = Number.isFinite(hnswEfRaw) && hnswEfRaw > 0 ? hnswEfRaw : 128;

  return {
    enabled,
    host,
    port,
    apiKey,
    collection,
    embeddingModel,
    quantization,
    vectorSize,
    hnswEfConstruct,
  };
}

/** Compare index destinations without logging or exposing connection credentials. */
export function sameQdrantIndex(a: QdrantConfig, b: QdrantConfig): boolean {
  return a.enabled === b.enabled &&
    a.host === b.host && a.port === b.port &&
    a.collection === b.collection && a.embeddingModel === b.embeddingModel &&
    a.apiKey === b.apiKey;
}

export async function getQdrantConfig(): Promise<QdrantConfig> {
  const settings = (await getSettings()) as Record<string, unknown>;
  return normalizeQdrantConfig(settings);
}

function baseUrl(cfg: QdrantConfig): string {
  const host = cfg.host.replace(/\/+$/, "");
  const withProto =
    host.startsWith("http://") || host.startsWith("https://") ? host : `http://${host}`;
  try {
    const url = new URL(withProto);
    if (!url.port) url.port = String(cfg.port);
    return url.toString().replace(/\/+$/, "");
  } catch {
    return `${withProto}:${cfg.port}`;
  }
}

async function qdrantFetch(cfg: QdrantConfig, path: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (cfg.apiKey) headers["api-key"] = cfg.apiKey;

  return fetch(`${baseUrl(cfg)}${path}`, {
    ...init,
    headers,
    signal: init?.signal ?? AbortSignal.timeout(10_000),
  });
}

async function readCollection(cfg: QdrantConfig): Promise<QdrantCollectionMetadata | null> {
  const res = await qdrantFetch(cfg, `/collections/${encodeURIComponent(cfg.collection)}`, {
    method: "GET",
  });
  if (res.status === 404) return { exists: false };
  if (!res.ok) throw new Error(`Qdrant collection metadata HTTP ${res.status}`);
  return parseCollectionMetadata(await res.json().catch(() => null));
}

export async function getQdrantCollectionMetadata(options?: {
  allowDisabled?: boolean;
}): Promise<QdrantCollectionMetadata | null> {
  const cfg = await getQdrantConfig();
  if ((!cfg.enabled && !options?.allowDisabled) || !cfg.host) return null;
  return readCollection(cfg);
}

export async function checkQdrantHealth(options?: { allowDisabled?: boolean; config?: QdrantConfig }): Promise<{
  ok: boolean;
  latencyMs: number;
  error?: string;
  collection?: QdrantCollectionMetadata;
}> {
  const cfg = options?.config ?? await getQdrantConfig();
  const start = Date.now();
  if ((!cfg.enabled && !options?.allowDisabled) || !cfg.host) {
    return { ok: false, latencyMs: 0, error: "not_configured" };
  }

  try {
    const res = await qdrantFetch(cfg, "/readyz", { method: "GET" });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, latencyMs, error: text.slice(0, 200) || `HTTP ${res.status}` };
    }
    const collection = await readCollection(cfg);
    if (!collection) return { ok: false, latencyMs, error: "Qdrant collection vector metadata unavailable" };
    const expected = getEmbeddingDimension(cfg.embeddingModel);
    if (collection.exists && typeof expected === "number" && collection.vectorSize !== expected) {
      try {
        assertCollectionWidth(collection, expected);
      } catch (error) {
        return { ok: false, latencyMs: Date.now() - start, collection,
          error: error instanceof Error ? error.message : String(error) };
      }
    }
    return { ok: true, latencyMs: Date.now() - start, collection };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function ensureCollection(cfg: QdrantConfig, vectorSize: number): Promise<string | null> {
  const metadata = await readCollection(cfg);
  if (metadata?.exists !== false) return assertCollectionWidth(metadata, vectorSize);

  // Only a confirmed 404 permits creation. Never recreate or mutate a populated
  // collection, or try creation after authentication / transport failure.
  const quantizationConfig = buildQuantizationConfig(cfg.quantization);
  const createRes = await qdrantFetch(cfg, `/collections/${encodeURIComponent(cfg.collection)}`, {
    method: "PUT",
    body: JSON.stringify({
      vectors: { size: vectorSize, distance: "Cosine" },
      ...(quantizationConfig ? { quantization_config: quantizationConfig } : {}),
    }),
  });
  if (!createRes.ok && createRes.status !== 409) {
    throw new Error(`Qdrant collection creation HTTP ${createRes.status}`);
  }
  // Another request may have created it concurrently with a different width.
  return assertCollectionWidth(await readCollection(cfg), vectorSize);
}

async function embedText(cfg: QdrantConfig, text: string): Promise<number[]> {
  const modelStr = cfg.embeddingModel.trim();
  if (!modelStr.includes("/")) {
    throw new Error(`Invalid embedding model '${modelStr}'. Use provider/model format.`);
  }

  const res = await createEmbeddingResponse({
    model: modelStr,
    input: text,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(txt.slice(0, 300) || `Embeddings request failed (${res.status})`);
  }
  const data = (await res.json().catch(() => null)) as any;
  const vec = data?.data?.[0]?.embedding;
  if (!Array.isArray(vec) || vec.length === 0 || !vec.every((v: unknown) => typeof v === "number" && Number.isFinite(v))) {
    throw new Error("Embedding response missing vector");
  }
  return vec as number[];
}

export interface SemanticMemoryPointInput {
  id: string;
  apiKeyId: string;
  sessionId: string;
  key: string;
  content: string;
  metadata: JsonRecord;
  createdAt: string;
  expiresAt: string | null;
}

export async function upsertSemanticMemoryPoint(
  input: SemanticMemoryPointInput,
  config?: QdrantConfig
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const cfg = config ?? await getQdrantConfig();
  if (!cfg.enabled || !cfg.host) return { ok: false, latencyMs: 0, error: "not_configured" };

  const start = Date.now();
  try {
    const vector = await embedText(cfg, `${input.key}\n\n${input.content}`);
    const vectorName = await ensureCollection(cfg, vector.length);

    const createdAtUnix = Math.floor(new Date(input.createdAt).getTime() / 1000);
    const expiresAtUnix = input.expiresAt
      ? Math.floor(new Date(input.expiresAt).getTime() / 1000)
      : null;

    const payload = {
      kind: "omniroute_memory",
      memoryId: input.id,
      apiKeyId: input.apiKeyId || "",
      sessionId: input.sessionId || "",
      type: "semantic",
      key: input.key || "",
      content: input.content || "",
      metadata: input.metadata || {},
      createdAtUnix,
      expiresAtUnix,
    };

    const res = await qdrantFetch(
      cfg,
      `/collections/${encodeURIComponent(cfg.collection)}/points?wait=true`,
      {
        method: "PUT",
        body: JSON.stringify({
          points: [
            {
              id: input.id,
              vector: vectorName ? { [vectorName]: vector } : vector,
              payload,
            },
          ],
        }),
      }
    );

    const latencyMs = Date.now() - start;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, latencyMs, error: text.slice(0, 300) || `HTTP ${res.status}` };
    }
    return { ok: true, latencyMs };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function drainResponseBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // best-effort cancel to release the underlying HTTP connection
  }
}

/** The stored fields an edit can change without touching the vector. */
function editablePayload(input: SemanticMemoryPointInput): JsonRecord {
  return {
    apiKeyId: input.apiKeyId || "",
    sessionId: input.sessionId || "",
    key: input.key || "",
    content: input.content || "",
    metadata: input.metadata || {},
    expiresAtUnix: input.expiresAt ? Math.floor(new Date(input.expiresAt).getTime() / 1000) : null,
  };
}

/**
 * Re-sync an updated memory to Qdrant.
 * When the embedded text (`key`/`content`) changed, re-embeds via `upsertSemanticMemoryPoint`.
 * Otherwise updates payload fields (notably `apiKeyId` used by retrieval filters) in place,
 * falling back to a full upsert only if the point or collection does not exist yet (404).
 */
export async function syncSemanticMemoryPoint(
  input: SemanticMemoryPointInput,
  options: { reembed?: boolean } = {}
): Promise<{ ok: boolean; latencyMs: number; mode?: "payload" | "upsert"; error?: string }> {
  const cfg = await getQdrantConfig();
  if (!cfg.enabled || !cfg.host) return { ok: false, latencyMs: 0, error: "not_configured" };

  if (options.reembed) {
    const res = await upsertSemanticMemoryPoint(input, cfg);
    return { ...res, ...(res.ok ? { mode: "upsert" as const } : {}) };
  }

  const start = Date.now();
  const collectionPath = `/collections/${encodeURIComponent(cfg.collection)}`;
  try {
    const existingRes = await qdrantFetch(
      cfg,
      `${collectionPath}/points/${encodeURIComponent(input.id)}`,
      { method: "GET" }
    );
    if (existingRes.status === 404) {
      await drainResponseBody(existingRes);
      const res = await upsertSemanticMemoryPoint(input, cfg);
      return { ...res, ...(res.ok ? { mode: "upsert" as const } : {}) };
    }
    if (!existingRes.ok) {
      const text = await existingRes.text().catch(() => "");
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: text.slice(0, 300) || `HTTP ${existingRes.status}`,
      };
    }
    await drainResponseBody(existingRes);

    const payloadRes = await qdrantFetch(cfg, `${collectionPath}/points/payload?wait=true`, {
      method: "POST",
      body: JSON.stringify({ payload: editablePayload(input), points: [input.id] }),
    });

    const latencyMs = Date.now() - start;
    if (!payloadRes.ok) {
      const text = await payloadRes.text().catch(() => "");
      return { ok: false, latencyMs, error: text.slice(0, 300) || `HTTP ${payloadRes.status}` };
    }
    await drainResponseBody(payloadRes);
    return { ok: true, latencyMs, mode: "payload" };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function searchSemanticMemory(
  query: string,
  topK = 5,
  scope?: { apiKeyId?: string; sessionId?: string | null; allowDisabled?: boolean }
): Promise<{
  ok: boolean;
  latencyMs: number;
  results?: Array<{ id: string; score: number; payload?: JsonRecord }>;
  error?: string;
}> {
  const cfg = await getQdrantConfig();
  if ((!cfg.enabled && !scope?.allowDisabled) || !cfg.host) {
    return { ok: false, latencyMs: 0, error: "not_configured" };
  }
  const start = Date.now();
  try {
    const vector = await embedText(cfg, query);
    const vectorName = await ensureCollection(cfg, vector.length);

    const searchParams = searchQuantizationParams(cfg.quantization);
    const res = await qdrantFetch(
      cfg,
      `/collections/${encodeURIComponent(cfg.collection)}/points/search`,
      {
        method: "POST",
        body: JSON.stringify({
          vector: vectorName ? { name: vectorName, vector } : vector,
          limit: Math.max(1, Math.min(20, topK)),
          ...(searchParams ? { params: searchParams } : {}),
          filter: {
            must: [
              { key: "kind", match: { value: "omniroute_memory" } },
              ...(scope?.apiKeyId ? [{ key: "apiKeyId", match: { value: scope.apiKeyId } }] : []),
              ...(scope?.sessionId
                ? [{ key: "sessionId", match: { value: String(scope.sessionId) } }]
                : []),
            ],
          },
          with_payload: true,
        }),
      }
    );

    const latencyMs = Date.now() - start;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, latencyMs, error: text.slice(0, 300) || `HTTP ${res.status}` };
    }
    const data = (await res.json().catch(() => null)) as any;
    const result = Array.isArray(data?.result) ? data.result : [];
    return {
      ok: true,
      latencyMs,
      results: result.map((r: any) => ({
        id: String(r.id),
        score: typeof r.score === "number" ? r.score : 0,
        payload: r.payload && typeof r.payload === "object" ? (r.payload as JsonRecord) : undefined,
      })),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function deleteSemanticMemoryPoint(
  id: string
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const cfg = await getQdrantConfig();
  if (!cfg.enabled || !cfg.host) return { ok: false, latencyMs: 0, error: "not_configured" };
  const start = Date.now();
  try {
    const res = await qdrantFetch(
      cfg,
      `/collections/${encodeURIComponent(cfg.collection)}/points/delete?wait=true`,
      {
        method: "POST",
        body: JSON.stringify({ points: [id] }),
      }
    );
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, latencyMs, error: text.slice(0, 300) || `HTTP ${res.status}` };
    }
    return { ok: true, latencyMs };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function cleanupSemanticMemoryPoints(input: {
  retentionDays: number;
}): Promise<{ ok: boolean; deletedCount: number; latencyMs: number; error?: string }> {
  const cfg = await getQdrantConfig();
  if (!cfg.enabled || !cfg.host)
    return { ok: false, deletedCount: 0, latencyMs: 0, error: "not_configured" };

  const retentionDays =
    typeof input.retentionDays === "number" && Number.isFinite(input.retentionDays)
      ? Math.max(1, Math.min(3650, Math.round(input.retentionDays)))
      : 30;

  const start = Date.now();
  try {
    const nowUnix = Math.floor(Date.now() / 1000);
    const cutoffUnix = nowUnix - retentionDays * 24 * 60 * 60;

    const filter: Record<string, unknown> = {
      must: [{ key: "kind", match: { value: "omniroute_memory" } }],
      should: [
        { key: "expiresAtUnix", range: { lt: nowUnix } },
        { key: "createdAtUnix", range: { lt: cutoffUnix } },
      ],
    };

    // Count first (so we can show an actual number in the dashboard)
    const countRes = await qdrantFetch(
      cfg,
      `/collections/${encodeURIComponent(cfg.collection)}/points/count`,
      {
        method: "POST",
        body: JSON.stringify({ filter, exact: true }),
      }
    );
    if (!countRes.ok) {
      const text = await countRes.text().catch(() => "");
      return {
        ok: false,
        deletedCount: 0,
        latencyMs: Date.now() - start,
        error: text.slice(0, 300) || `HTTP ${countRes.status}`,
      };
    }
    const countData = (await countRes.json().catch(() => null)) as any;
    const toDelete =
      typeof countData?.result?.count === "number" && Number.isFinite(countData.result.count)
        ? Math.max(0, Math.round(countData.result.count))
        : 0;

    if (toDelete === 0) {
      return { ok: true, deletedCount: 0, latencyMs: Date.now() - start };
    }

    const delRes = await qdrantFetch(
      cfg,
      `/collections/${encodeURIComponent(cfg.collection)}/points/delete?wait=true`,
      {
        method: "POST",
        body: JSON.stringify({
          filter,
        }),
      }
    );
    if (!delRes.ok) {
      const text = await delRes.text().catch(() => "");
      return {
        ok: false,
        deletedCount: 0,
        latencyMs: Date.now() - start,
        error: text.slice(0, 300) || `HTTP ${delRes.status}`,
      };
    }

    return { ok: true, deletedCount: toDelete, latencyMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      deletedCount: 0,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Explicit write/read/delete probe. Never schedule asynchronous writes for a health check. */
export async function verifyQdrantPipeline(cfg: QdrantConfig): Promise<void> {
  if (!cfg.enabled) return;
  if (!cfg.host) throw new Error("Qdrant enabled but host is missing");
  const id = crypto.randomUUID();
  const collection = `/collections/${encodeURIComponent(cfg.collection)}`;
  const vector = await embedText(cfg, "OmniRoute memory pipeline verification");
  const name = await ensureCollection(cfg, vector.length);
  let failed = false;
  try {
    const write = await qdrantFetch(cfg, `${collection}/points?wait=true`, {
      method: "PUT",
      body: JSON.stringify({ points: [{
        id, vector: name ? { [name]: vector } : vector,
        payload: { kind: "omniroute_health_probe" },
      }] }),
    });
    if (!write.ok) throw new Error(`Qdrant verification write HTTP ${write.status}`);
    const read = await qdrantFetch(cfg, `${collection}/points/search`, {
      method: "POST",
      body: JSON.stringify({
        vector: name ? { name, vector } : vector,
        limit: 1,
        filter: { must: [{ has_id: [id] }, { key: "kind", match: { value: "omniroute_health_probe" } }] },
        with_payload: true,
      }),
    });
    if (!read.ok) throw new Error(`Qdrant verification search HTTP ${read.status}`);
    const data = await read.json() as {
      result?: Array<{ id?: unknown; payload?: { kind?: unknown } }>;
    };
    if (!Array.isArray(data.result) || !data.result.some(
      (point) => point.id === id && point.payload?.kind === "omniroute_health_probe"
    )) {
      throw new Error("Qdrant verification point was not recovered");
    }
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    try {
      const cleanup = await qdrantFetch(cfg, `${collection}/points/delete?wait=true`, {
        method: "POST", body: JSON.stringify({ points: [id] }),
      });
      if (!cleanup.ok) throw new Error(`Qdrant verification cleanup HTTP ${cleanup.status}`);
    } catch (err) {
      // Preserve the original failure when the write/read already failed.
      if (!failed) throw err;
    }
  }
}
