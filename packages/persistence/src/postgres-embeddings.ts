import { decodeCanonicalNode, type RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  type BelievedDeed,
  beliefWords,
  type PerceptionRecordedPayload,
} from "@clockgrove/contracts";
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
    /** The space whose budgets the call spends. */
    spaceId?: string;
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

type EmbeddingSentence = (
  type: string,
  payload: object | undefined,
  fallback: string,
  nameOf: (id: string) => string,
  policy: unknown,
  perception: PerceptionRecordedPayload | null,
) => string;

interface MemoryDetails {
  actor_id: string;
  payload: {
    proposition: { subject: string; relation: string; object: string };
    deed?: BelievedDeed;
    status: string;
    confidence: number;
    participants: string[];
    sourceEventType: string;
    place: { spaceId: string };
  };
  kernel_event: unknown;
  ending_text: string | null;
  media_text: string | null;
  brought_kind: string | null;
  perception: PerceptionRecordedPayload | null;
  policy: {
    entities: readonly { id: string; name: string; group?: string; discoverBy?: string }[];
    spaces: readonly { id: string; name: string }[];
  } | null;
}

/** The caller supplies the queue consumer's authorized transaction; this adapter never grants access. */
export class PostgreSqlCognitiveEmbeddings {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly embeddingSentence?: EmbeddingSentence,
  ) {}

  private async memoryText(item: CognitiveEmbeddingItem): Promise<string> {
    const result = await this.client.query(
      `SELECT c.actor_id, c.payload, e.payload->'kernelEvent' AS kernel_event,
        CASE WHEN e.event_type='visitor.media' THEN e.payload->>'text' END AS media_text,
        CASE WHEN e.event_type='visitor.commons' THEN e.payload#>>'{fact,says}' END AS ending_text,
        CASE WHEN e.event_type='visitor.media' AND e.payload ? 'mediaId' THEN e.payload->>'kind' END AS brought_kind,
        p.payload AS perception,
        (SELECT policy
           FROM clockgrove_birth.pack_installations installation
           JOIN clockgrove_birth.pack_artifact_resources resource USING (tenant_id,pack_id,pack_version)
           CROSS JOIN LATERAL (SELECT convert_from(resource.content,'UTF8')::jsonb AS policy) decoded
          WHERE installation.tenant_id=i.tenant_id AND installation.world_id=i.world_id
            AND resource.resource_kind='policies' AND policy->>'type'='clockgrove.visitor-policy') AS policy
       FROM clockgrove.cognitive_search i
       JOIN clockgrove.cognitive_events c USING (tenant_id,world_id,timeline_id,actor_id,event_id)
       LEFT JOIN clockgrove.cognitive_events p ON p.tenant_id=c.tenant_id AND p.world_id=c.world_id
         AND p.timeline_id=c.timeline_id AND p.actor_id=c.actor_id AND p.event_type='PerceptionRecorded'
         AND p.event_id=c.payload->'perceptionIds'->>0 AND p.payload->>'sourceEventId'=c.payload->>'sourceEventId'
       LEFT JOIN clockgrove.events e ON e.tenant_id=c.tenant_id AND e.world_id=c.world_id
         AND e.timeline_id=c.timeline_id AND e.event_id=c.payload->>'sourceEventId'
         AND e.event_type=c.payload->>'sourceEventType' AND e.privacy_class='public_scene'
       WHERE i.tenant_id=$1 AND i.world_id=$2 AND i.timeline_id=$3 AND i.source_kind=$4
         AND i.source_id=$5 AND i.revision=$6 AND i.source_hash=$7`,
      [
        item.tenantId,
        item.worldId,
        item.timelineId,
        item.sourceKind,
        item.sourceId,
        item.revision,
        item.sourceHash,
      ],
    );
    const row = result.rows[0] as MemoryDetails | undefined;
    if (!row) throw new Error("embedding memory unavailable");
    const { payload, policy } = row;
    const labels = [...(policy?.entities ?? []), ...(policy?.spaces ?? [])].filter(
      (item) => !("group" in item || "discoverBy" in item),
    );
    const nameOf = (id: string) => labels.find((item) => item.id === id)?.name ?? id;
    const words = (value: string) => value.replace(/[._-]+/g, " ");
    if (item.sourceKind === "belief") {
      const { proposition } = payload;
      const said = beliefWords(
        { ...payload, proposition: { ...proposition, relation: words(proposition.relation) } },
        nameOf,
      );
      return `belief: ${said} (${payload.status}, confidence ${payload.confidence}).`;
    }
    const { sourceEventType: type, participants, place } = payload;
    const event = row.kernel_event === null ? undefined : decodeCanonicalNode(row.kernel_event);
    const fields =
      event && typeof event === "object" && "payload" in event
        ? (event.payload as Record<string, unknown>)
        : undefined;
    const names = participants.map(nameOf).join(" and ");
    const fallback = `The event was ${words(type)}.`;
    // A reduced perception may omit the event's participants. Never restore them from the journal.
    let sentence = fallback;
    if (row.ending_text !== null) {
      sentence = `${nameOf(row.actor_id)} heard how a game ended: ${row.ending_text}`;
    } else if (type === "visitor.media" && row.media_text !== null) {
      // Found media's words are what the actor perceived, only at full detail.
      if (row.perception?.detailLevel === "full")
        sentence = `${nameOf(row.actor_id)} ${row.perception.modality === "sound" ? "heard" : "saw"}: ${row.media_text}`;
    } else if (type === "visitor.media" && row.brought_kind !== null) {
      // A brought thing's words can be erased, so no vector is ever computed from them.
      if (row.perception?.detailLevel === "full")
        sentence = `${nameOf(row.actor_id)} ${row.perception.modality === "sound" ? "heard" : "saw"} a ${row.brought_kind} a visitor brought.`;
    } else if (fields && (participants.length > 0 || row.perception?.perceived)) {
      if (
        participants.length > 0 &&
        type === "social.told" &&
        fields.recipientId === row.actor_id &&
        typeof fields.subjectId === "string" &&
        typeof fields.relation === "string"
      ) {
        sentence = `${nameOf(row.actor_id)} heard testimony about ${nameOf(fields.subjectId)} (${words(fields.relation)}).`;
      } else if (this.embeddingSentence) {
        sentence = this.embeddingSentence(
          type,
          fields,
          fallback,
          (id) => (participants.includes(id) ? nameOf(id) : "something"),
          policy,
          row.perception,
        );
      }
    }
    return `episode: ${sentence} ${names || "Someone"} in ${nameOf(place.spaceId)}.`;
  }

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
        found.rows[0] as {
          item: { content: string; sourceSpan: Record<string, unknown>; spaceId: string } | null;
        }
      ).item;
      if (input === null) return "duplicate";
      const text = item.sourceKind === "source" ? input.content : await this.memoryText(item);
      const embedded = await route.embed({ text, signal, spaceId: input.spaceId });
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
