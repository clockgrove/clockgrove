/** Projection identity: changing input, model, dimension or normalization rebuilds the projection. */
export const EMBEDDING_ROUTE = {
  alias: "memory.embedding",
  model: "google/gemini-embedding-001",
  dimension: 1536,
  version: "google/gemini-embedding-001/1536/truncate-l2-v1/readable-v1",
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
  embed(request: {
    text: string;
    signal: AbortSignal;
    /** The causing principal's safety identifier (issue 270); absent when no principal caused it. */
    safetyIdentifier?: string;
  }): Promise<EmbeddingResult>;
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
  readonly route;
  constructor(
    model: `scripted/${string}`,
    private readonly resolve: (
      text: string,
      signal: AbortSignal,
    ) => readonly number[] | Promise<readonly number[]>,
  ) {
    this.route = {
      ...EMBEDDING_ROUTE,
      model,
      version: `${model}/${EMBEDDING_ROUTE.dimension}/truncate-l2-v1`,
    };
  }

  async embed(request: Parameters<EmbeddingPort["embed"]>[0]): Promise<EmbeddingResult> {
    request.signal.throwIfAborted();
    const values = await this.resolve(request.text, request.signal);
    request.signal.throwIfAborted();
    return {
      ...this.route,
      vector: normalizeEmbedding(values),
      inputTokens: null,
    };
  }
}

/** Offline word counts use SHA-256 buckets and never call a model service. */
export const offlineEmbeddings = new ScriptedEmbeddingAdapter(
  "scripted/word-count-sha256-v1",
  async (text, signal) => {
    const counts = new Map<string, number>();
    for (const match of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
      counts.set(match[0], (counts.get(match[0]) ?? 0) + 1);
    }
    // Keep a punctuation-only or empty input a valid scripted vector.
    if (counts.size === 0) counts.set(text, 1);
    const vector = Array<number>(EMBEDDING_ROUTE.dimension).fill(0);
    const encoder = new TextEncoder();
    for (const [word, count] of counts) {
      signal.throwIfAborted();
      const digest = await crypto.subtle.digest("SHA-256", encoder.encode(word));
      const index = new DataView(digest).getUint32(0) % vector.length;
      vector[index] = vector[index]! + count;
    }
    return vector;
  },
);
