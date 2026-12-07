import type { PostgreSqlClient } from "./postgres-transaction.js";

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
