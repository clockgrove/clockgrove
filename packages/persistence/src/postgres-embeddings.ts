import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

export type CognitiveEmbeddingItem = Pick<
  CognitiveEmbeddingWrite,
  | "tenantId"
  | "worldId"
  | "timelineId"
  | "sourceKind"
  | "sourceId"
  | "revision"
  | "chunkOrdinal"
  | "sourceHash"
>;

/** Route-neutral structural seam; the runtime supplies its existing EmbeddingPort. */
export interface CognitiveEmbeddingRoute {
  readonly alias: string;
  readonly version: string;
  embed(request: {
    text: string;
    signal: AbortSignal;
    safetyIdentifier?: string;
  }): Promise<
    Pick<CognitiveEmbeddingWrite, "alias" | "version" | "model" | "dimension" | "vector">
  >;
}

/** One rebuildable indexed item; sourceSpan preserves the producer's citation boundaries. */
export interface CognitiveEmbeddingWrite {
  tenantId: string;
  worldId: string;
  timelineId: string;
  sourceKind: "source" | "belief" | "episode";
  sourceId: string;
  revision: number;
  chunkOrdinal: number;
  sourceHash: string;
  sourceSpan: Readonly<Record<string, unknown>>;
  alias: string;
  version: string;
  model: string;
  dimension: number;
  vector: readonly number[];
}

/** The caller supplies the queue consumer's authorized transaction; this adapter never grants access. */
export class PostgreSqlCognitiveEmbeddings {
  constructor(private readonly client: PostgreSqlClient) {}

  async pending(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    alias: string,
    version: string,
  ): Promise<readonly CognitiveEmbeddingItem[]> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        "SELECT clockgrove.pending_cognitive_embeddings($1,$2,$3,$4) AS item",
        [authorization.tenantId, worldId, alias, version],
      );
      return result.rows.map((row) => (row as { item: CognitiveEmbeddingItem }).item);
    });
  }

  /** Revalidates a queue hint against the canonical index before reading text or calling a provider. */
  async index(
    authorization: RuntimeAuthorizationContext,
    item: CognitiveEmbeddingItem,
    route: CognitiveEmbeddingRoute,
    signal: AbortSignal,
  ): Promise<"written" | "duplicate"> {
    return withClientTransaction(this.client, { authorization }, async () => {
      if (
        authorization.tenantId !== item.tenantId ||
        authorization.principalId !== `system:world:${item.worldId}`
      )
        throw new Error("embedding authority refused");
      // Serialize duplicate deliveries before the provider call as well as at the projection key.
      await this.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        JSON.stringify([
          item.tenantId,
          item.worldId,
          item.timelineId,
          item.sourceKind,
          item.sourceId,
          item.revision,
          item.chunkOrdinal,
          item.sourceHash,
          route.alias,
          route.version,
        ]),
      ]);
      signal.throwIfAborted();
      const found = await this.client.query(
        "SELECT clockgrove.cognitive_embedding_input($1::jsonb,$2,$3) AS item",
        [JSON.stringify(item), route.alias, route.version],
      );
      const input = (
        found.rows[0] as { item: { content: string; sourceSpan: Record<string, unknown> } | null }
      ).item;
      if (input === null) return "duplicate";
      const embedded = await route.embed({ text: input.content, signal });
      signal.throwIfAborted();
      if (embedded.alias !== route.alias || embedded.version !== route.version)
        throw new Error("embedding route mismatch");
      return this.write({ ...item, ...embedded, sourceSpan: input.sourceSpan });
    });
  }

  async write(item: CognitiveEmbeddingWrite): Promise<"written" | "duplicate"> {
    if (
      item.dimension !== 1536 ||
      item.vector.length !== item.dimension ||
      item.vector.some((value) => !Number.isFinite(value)) ||
      Math.hypot(...item.vector) === 0
    )
      throw new TypeError("invalid embedding");
    const result = await this.client.query(
      "SELECT clockgrove.write_cognitive_embedding($1::jsonb) AS written",
      [
        JSON.stringify({
          tenant_id: item.tenantId,
          world_id: item.worldId,
          timeline_id: item.timelineId,
          source_kind: item.sourceKind,
          source_id: item.sourceId,
          revision: item.revision,
          chunk_ordinal: item.chunkOrdinal,
          source_hash: item.sourceHash,
          source_span: item.sourceSpan,
          alias: item.alias,
          version: item.version,
          model: item.model,
          dimension: item.dimension,
          embedding: JSON.stringify(item.vector),
          principal_id: `system:world:${item.worldId}`,
        }),
      ],
    );
    return (result.rows[0] as { written: boolean }).written ? "written" : "duplicate";
  }
}
