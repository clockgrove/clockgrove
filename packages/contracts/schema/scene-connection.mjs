import { z } from "zod";
import {
  SCENE_CLIENT_VERSION,
  SCENE_PROJECTION_VERSION,
  SCENE_PROTOCOL_VERSION,
} from "../src/scene-versions.ts";

const protocolVersion = z.literal(SCENE_PROTOCOL_VERSION);
const opaqueId = z.string().regex(/^\S(?:[\s\S]*\S)?$/u);
const nonNegativeInteger = z.number().int().min(0);
const revision = z.string().regex(/^(?:0|[1-9][0-9]*)$/u);

const text = z.string().regex(/\S/u);
const perception = {
  protocolVersion,
  type: z.literal("perception"),
  cursor: opaqueId,
  resolverVersion: opaqueId,
  reasonCode: z.enum([
    "direct-target",
    "event-actor",
    "containing-space",
    "space-contents",
    "nearby-peer",
    "ancestor-space",
    "explicit-subscriber",
  ]),
  modality: z.enum(["sight", "sound", "smell", "touch", "social", "system", "interpreted"]),
  simulationTime: revision,
  spaceId: opaqueId,
  // Visitor-policy caption limit. The renderer counts UTF-16 units, a stricter bound.
  description: text.max(4096),
};

/** The connection wire contracts, distinct from the SDK's decoded bigint values. */
export const connectionSchemas = {
  TicketRequest: z.strictObject({
    tenantId: opaqueId,
    worldId: opaqueId,
    timelineId: opaqueId,
    spaceId: opaqueId,
  }),
  TicketResponse: z.strictObject({
    ticket: z.string().regex(/^[A-Za-z0-9_.-]{1,4096}$/u),
    expiresAt: nonNegativeInteger,
    expiresInMs: nonNegativeInteger,
    authenticationExpiresInMs: nonNegativeInteger,
  }),
  Compatibility: z.strictObject({
    projectionVersion: z.literal(SCENE_PROJECTION_VERSION),
    clientVersion: z.literal(SCENE_CLIENT_VERSION),
  }),
  Resume: z.strictObject({
    protocolVersion,
    type: z.literal("resume"),
    lastAppliedRevision: revision.nullable(),
    lastPerceptionCursor: opaqueId.optional(),
  }),
  PerceptionAck: z.strictObject({
    protocolVersion,
    type: z.literal("perception_ack"),
    cursor: opaqueId,
  }),
  WhoIsHere: z.strictObject({
    protocolVersion,
    type: z.literal("who_is_here"),
  }),
  WhoIsHereResult: z.strictObject({
    protocolVersion,
    type: z.literal("who_is_here_result"),
    actors: z.array(
      z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("inhabitant"), id: opaqueId, name: text }),
        z.strictObject({
          kind: z.literal("visitor"),
          id: opaqueId,
          name: text,
          status: z.enum(["active", "away"]),
          idleMs: nonNegativeInteger,
        }),
      ]),
    ),
  }),
  Presence: z.strictObject({
    protocolVersion,
    type: z.literal("presence"),
    kind: z.literal("visitor"),
    id: opaqueId,
    name: text,
    event: z.enum(["arrived", "left", "away", "back"]),
  }),
  DescribeSpace: z.strictObject({
    protocolVersion,
    type: z.literal("describe_space"),
  }),
  Perception: z.discriminatedUnion("detailLevel", [
    z.strictObject({
      ...perception,
      detailLevel: z.literal("full"),
      actorId: opaqueId.optional(),
      targetId: opaqueId.optional(),
      hearingCause: z.strictObject({ act: text, commandId: opaqueId }).optional(),
      waterLevels: z
        .array(z.strictObject({ level: nonNegativeInteger, description: text }))
        .optional(),
      speech: z
        .strictObject({
          kind: z.enum(["say", "emote", "whisper"]),
          speakerPersonaId: opaqueId,
          text: text.max(512),
        })
        .optional(),
      media: z
        .strictObject({
          kind: z.enum(["recording", "photograph", "film"]),
          text: text.max(4000),
          assetId: opaqueId.optional(),
        })
        .optional(),
    }),
    z.strictObject({ ...perception, detailLevel: z.literal("reduced") }),
  ]),
  PerceptionGap: z.strictObject({
    protocolVersion,
    type: z.literal("perception_gap"),
  }),
  SpaceDescription: z.strictObject({
    protocolVersion,
    type: z.literal("space_description"),
    spaceId: opaqueId,
    name: text,
    description: text,
    proper: z.literal(true).optional(),
    article: text.optional(),
    exits: z.array(
      z.strictObject({
        name: text,
        to: opaqueId.optional(),
        destination: text.optional(),
        destinationProper: z.literal(true).optional(),
        destinationArticle: text.optional(),
      }),
    ),
    entities: z.array(
      z.strictObject({
        id: opaqueId,
        name: text,
        proper: z.literal(true).optional(),
        article: text.optional(),
        description: text,
        visibleState: z.array(text),
      }),
    ),
  }),
  Ack: z.strictObject({
    protocolVersion,
    type: z.literal("ack"),
    revision,
    connectionVersion: nonNegativeInteger,
  }),
  Recovery: z.strictObject({
    protocolVersion,
    type: z.literal("recovery"),
    reason: z.enum([
      "snapshot_required",
      "revision_unavailable",
      "backpressure",
      "runtime_restarted",
    ]),
  }),
  Disconnect: z.strictObject({
    protocolVersion,
    type: z.literal("disconnect"),
    reason: z.enum([
      "malformed_control",
      "unsupported_protocol",
      "unauthorized",
      "stale_authority_epoch",
      "authentication_expired",
      "internal_error",
    ]),
  }),
};
