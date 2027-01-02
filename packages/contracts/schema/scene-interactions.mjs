import { z } from "zod";
import { connectionSchemas } from "./scene-connection.mjs";

const scope = connectionSchemas.TicketRequest;
const text = z.string().min(1);
const id = z.string().regex(/^\S(?:[\s\S]*\S)?$/u);
const revision = z.string().regex(/^(?:0|[1-9][0-9]*)$/u);
const timestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u);
const actionKind = z.enum([
  "talk",
  "observe",
  "inspect",
  "remember",
  "history",
  "influence",
  "why",
]);
const attribution = z.strictObject({ principalId: id, personaId: id.nullable() });
const speech = z.strictObject({
  type: z.literal("public_speech"),
  messageId: text,
  scope,
  speakerId: id,
  text,
  sentAt: timestamp,
});
const resourceIntent = {
  version: z.literal(1),
  ...scope.shape,
  intentId: text,
  objectId: id,
  resourceKind: text,
  expectedRevision: revision,
};
const target = (kind) => z.strictObject({ kind: z.literal(kind), objectId: id });
function resourceReceipt(fields) {
  const common = { intentId: text, commandId: text, objectId: id, attribution, ...fields };
  return z.union([
    z.strictObject({
      ...common,
      status: z.literal("committed"),
      revision,
      consequences: z.array(z.strictObject({ eventId: id, type: text })),
    }),
    z.strictObject({ ...common, status: z.literal("rejected"), reason: text }),
  ]);
}

export const interactionSchemas = {
  FeedSummary: z.strictObject({
    id: text,
    simTimeMs: revision,
    kind: z.literal("material"),
    text,
    sourceEventIds: z.array(id),
  }),
  InteractionSummary: z.strictObject({
    entityId: id,
    mode: z.enum(["inspectable", "reactive", "cognitive", "interpreted", "canonical"]),
    actions: z.array(
      z.union([
        z.strictObject({ kind: actionKind, availability: z.literal("enabled") }),
        z.strictObject({
          kind: actionKind,
          availability: z.literal("disabled"),
          reason: z.enum(["command_grant_required", "conversation_not_permitted"]),
        }),
      ]),
    ),
  }),
  ChangeViewedSpace: z.strictObject({
    type: z.literal("change_viewed_space"),
    requestId: text,
    scope,
    targetSpaceId: id,
    selectedEntityId: id.optional(),
  }),
  FollowDisposition: z.union([
    z.strictObject({
      requestId: text,
      disposition: z.enum(["followed", "stayed_within_space"]),
      scope,
      selectedEntityId: id,
      authorized: z.literal(true),
      projectable: z.literal(true),
    }),
    z.strictObject({
      requestId: text,
      disposition: z.enum(["permission_denied", "target_hidden", "unavailable"]),
      selectedEntityId: z.null(),
    }),
  ]),
  PrivateCaretakerTalk: z.strictObject({
    type: z.literal("private_caretaker_talk"),
    messageId: text,
    scope,
    principalId: id,
    caretakerId: id,
    caretakerName: text,
    actorId: id,
    text,
    sentAt: timestamp,
  }),
  PublicSpeech: speech,
  InfluenceRequest: z.strictObject(resourceIntent),
  InfluenceReceipt: resourceReceipt({ audience: target("influence") }),
  GiftRequest: z.strictObject({
    ...resourceIntent,
    fromObjectId: id,
    resourceKind: z
      .string()
      .max(64)
      .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u),
  }),
  GiftReceipt: resourceReceipt({ fromObjectId: id, audience: target("gift") }),
  SayRequest: z.strictObject({
    version: z.literal(1),
    ...scope.shape,
    messageId: text,
    actorId: id,
    text,
    channel: text.optional(),
    threadId: text.optional(),
    ingress: z
      .strictObject({
        sourceIdentityAssertion: z
          .strictObject({ kind: z.literal("authenticated_session"), subject: text })
          .optional(),
        mediaReferences: z.array(text).max(0).optional(),
        replyMetadata: z.strictObject({ messageId: text }).nullable().optional(),
        authorityMode: z.literal("member").optional(),
      })
      .optional(),
  }),
  SayReceipt: z.strictObject({
    type: z.literal("public_say"),
    referral: z.strictObject({ text, resource: text }).optional(),
    speech,
    attribution,
    audience: z
      .strictObject({
        resolverVersion: text.min(1),
        observers: z.array(
          z.strictObject({
            observerId: text,
            reason: z.enum([
              "direct-target",
              "event-actor",
              "containing-space",
              "space-contents",
              "nearby-peer",
              "ancestor-space",
              "explicit-subscriber",
            ]),
            detailLevel: z.enum(["full", "reduced"]),
          }),
        ),
      })
      .optional(),
  }),
};
