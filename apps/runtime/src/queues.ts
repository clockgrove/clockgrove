import {
  type IngestionIndexChunk,
  type IngestionWorkflowEnvelope,
  ingestionIndexReference,
} from "@clockgrove/application";
import {
  ContractDecodeError,
  decodeQueueEnvelope,
  type QueueChannel,
  type QueueEnvelope,
} from "@clockgrove/contracts";

/** A transport-boundary refusal; handler failures keep their original error type. */
export class QueueMessageRefusedError extends Error {
  constructor(
    readonly code: "malformed" | "inconsistent",
    message: string = code,
  ) {
    super(message);
    this.name = "QueueMessageRefusedError";
  }
}

export interface QueueMessageHandler<TPayload = unknown> {
  handle(message: QueueEnvelope<TPayload>): Promise<void>;
}

export class TypedQueueConsumer<TPayload = unknown> {
  constructor(
    readonly channel: QueueChannel,
    private readonly handler: QueueMessageHandler<TPayload>,
  ) {}

  async consume(value: unknown, decodePayload: (value: unknown) => TPayload): Promise<void> {
    let envelope: QueueEnvelope<TPayload>;
    try {
      envelope = decodeQueueEnvelope(value, (payload) => decodePayload(payload));
    } catch (error) {
      if (error instanceof ContractDecodeError) throw new QueueMessageRefusedError("malformed");
      throw error;
    }
    if (envelope.channel !== this.channel)
      throw new QueueMessageRefusedError("malformed", "queue channel does not match consumer");
    // Decoding preserves untrusted data; it does not construct an execution context.
    await this.handler.handle(envelope);
  }
}

export type RuntimeQueueConsumers = Readonly<{
  worldReactions: TypedQueueConsumer;
  cognitiveIndexing: TypedQueueConsumer;
  externalEffects: TypedQueueConsumer;
}>;

export function ingestionIndexConsumer(
  consume: (
    envelope: IngestionWorkflowEnvelope,
    chunk: IngestionIndexChunk,
  ) => Promise<"accepted" | "stale" | "invalid">,
): TypedQueueConsumer {
  return new TypedQueueConsumer("cognitive-indexing", {
    async handle(message) {
      let reference: ReturnType<typeof ingestionIndexReference>;
      try {
        reference = ingestionIndexReference(message);
      } catch (error) {
        if (error instanceof ContractDecodeError) throw new QueueMessageRefusedError("malformed");
        throw error;
      }
      if ((await consume(reference.envelope, reference.chunk)) === "invalid")
        throw new QueueMessageRefusedError("inconsistent");
    },
  });
}

/** Channels whose effect handlers have not shipped keep refusing delivery. */
export function refusingRuntimeQueueConsumers(): RuntimeQueueConsumers {
  const handler: QueueMessageHandler = {
    async handle() {
      throw new Error("runtime queue effect is unavailable in Wave 0");
    },
  };
  return {
    worldReactions: new TypedQueueConsumer("world-reactions", handler),
    cognitiveIndexing: new TypedQueueConsumer("cognitive-indexing", handler),
    externalEffects: new TypedQueueConsumer("external-effects", handler),
  };
}

/** Embedding hints carry identities only; the system writer resolves their canonical indexed text. */
export function cognitiveEmbeddingConsumer(
  ingestion: TypedQueueConsumer,
  index: (item: import("@clockgrove/persistence").CognitiveEmbeddingItem) => Promise<unknown>,
): TypedQueueConsumer {
  return new TypedQueueConsumer("cognitive-indexing", {
    async handle(message) {
      const payload = message.payload;
      if (
        typeof payload !== "object" ||
        payload === null ||
        !("kind" in payload) ||
        payload.kind !== "embedding"
      ) {
        return ingestion.consume(message, (value) => value);
      }
      const item = payload as Record<string, unknown>;
      if (
        Object.keys(item).length !== 7 ||
        !["source", "belief", "episode"].includes(String(item.sourceKind)) ||
        typeof item.sourceId !== "string" ||
        item.sourceId.length === 0 ||
        !Number.isSafeInteger(item.revision) ||
        Number(item.revision) < 1 ||
        !Number.isSafeInteger(item.chunkOrdinal) ||
        Number(item.chunkOrdinal) < 0 ||
        typeof item.sourceHash !== "string" ||
        !/^[0-9a-f]{64}$/.test(item.sourceHash) ||
        item.version !== 1 ||
        message.worldId === undefined ||
        message.timelineId === undefined
      )
        throw new QueueMessageRefusedError("malformed");
      await index({
        tenantId: message.tenantId,
        worldId: message.worldId,
        timelineId: message.timelineId,
        sourceKind: item.sourceKind as "source" | "belief" | "episode",
        sourceId: item.sourceId,
        revision: Number(item.revision),
        chunkOrdinal: Number(item.chunkOrdinal),
        sourceHash: item.sourceHash,
      });
    },
  });
}
