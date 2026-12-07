/** Projection identity: changing model, dimension or normalization rebuilds the projection. */
export const EMBEDDING_ROUTE = {
  alias: "memory.embedding",
  model: "google/gemini-embedding-001",
  dimension: 1536,
  version: "google/gemini-embedding-001/1536/truncate-l2-v1",
} as const;

export interface EmbeddingResult {
  alias: string;
  model: string;
  version: string;
  dimension: number;
  vector: number[];
  inputTokens: number | null;
}

export interface EmbeddingPort {
  embed(request: { text: string; signal: AbortSignal }): Promise<EmbeddingResult>;
}

export function normalizeEmbedding(values: readonly number[]): number[] {
  const vector = values.slice(0, EMBEDDING_ROUTE.dimension);
  if (
    vector.length !== EMBEDDING_ROUTE.dimension ||
    vector.some((value) => !Number.isFinite(value))
  )
    throw new Error("vector_unavailable");
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm === 0) throw new Error("vector_unavailable");
  return vector.map((value) => value / norm);
}

/** Explicit deterministic route for offline evaluation; never selected as a provider fallback. */
export class ScriptedEmbeddingAdapter implements EmbeddingPort {
  constructor(private readonly resolve: (text: string) => readonly number[]) {}

  async embed(request: Parameters<EmbeddingPort["embed"]>[0]): Promise<EmbeddingResult> {
    request.signal.throwIfAborted();
    return {
      ...EMBEDDING_ROUTE,
      vector: normalizeEmbedding(this.resolve(request.text)),
      inputTokens: null,
    };
  }
}
