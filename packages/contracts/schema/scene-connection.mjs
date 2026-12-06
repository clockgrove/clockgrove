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
