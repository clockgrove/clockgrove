import { z } from "zod";
import { SCENE_PROTOCOL_VERSION } from "../src/scene-versions.ts";
import { browserSchemas } from "./scene-browser.mjs";
import { connectionSchemas } from "./scene-connection.mjs";
import { interactionSchemas } from "./scene-interactions.mjs";

const text = z.string().min(1);
const id = z.string().regex(/^\S(?:[\s\S]*\S)?$/u);
const trimmed = z.string().regex(/^\S(?:[\s\S]*\S)?$/u);
const integer = z.number().int();
const positive = integer.min(1);
const revision = z.string().regex(/^(?:0|[1-9][0-9]*)$/u);
const decimal = z.string().regex(/^(?:0|-?[1-9][0-9]*)$/u);
const vector = z.array(decimal);
const surfaceDecimal = z.string().regex(/^-?(0|[1-9][0-9]*)$/u);
const bounded = (min, max) => integer.min(min).max(max);
const scope = connectionSchemas.TicketRequest.shape;
const weather = browserSchemas.LivingWeather;
const entity = browserSchemas.LivingEntity;
const frame = browserSchemas.LivingFrame;
const space = z.strictObject({ spaceId: id, label: text, parentSpaceId: id.optional() });
const interaction = interactionSchemas.InteractionSummary;
const pack = z.strictObject({ id: text, version: text });
const route = z.strictObject({ frameId: id, frameVersion: positive, from: vector, to: vector });
const point = vector.min(2).max(3);
const movementBase = {
  objectId: id,
  startedAt: revision,
  waypoints: z.array(point).min(1).max(66),
  unitsPerSecond: z.string().regex(/^[1-9][0-9]*$/u),
  destination: point,
};
const movement = z.union([
  z.strictObject({ ...movementBase, status: z.literal("active") }),
  z.strictObject({
    ...movementBase,
    status: z.enum(["completed", "interrupted"]),
    endedAt: revision,
  }),
]);
const activity = z.strictObject({
  objectId: id,
  action: text,
  words: text.optional(),
  atTarget: z.literal(true).optional(),
});
const cognition = z.strictObject({
  ref: text,
  kind: z.enum(["belief", "memory"]),
  actorId: id,
  targetObjectId: id,
  value: integer,
});
const surfaceHost = z.union([
  z.strictObject({ kind: z.literal("object"), objectId: id }),
  z.strictObject({
    kind: z.literal("region"),
    regionId: trimmed,
    frameId: trimmed,
    frameVersion: bounded(1, 2 ** 31 - 1),
    min: z.array(surfaceDecimal).length(2),
    max: z.array(surfaceDecimal).length(2),
  }),
]);
const surfaces = z.strictObject({
  hold: z.strictObject({ rainIntensity: bounded(0, 10000), until: revision }).optional(),
  zones: z.array(
    z.strictObject({
      zoneId: trimmed,
      host: surfaceHost,
      channels: z.array(
        z.strictObject({
          channel: trimmed,
          value: bounded(0, 1000000),
          max: bounded(1, 1000000),
          bands: z.array(trimmed),
        }),
      ),
      markCapacity: bounded(0, 256),
      marks: z.array(
        z.strictObject({
          actorId: id.nullable(),
          at: revision,
          intensity: bounded(1, 10000),
          point: z.strictObject({ u: bounded(0, 10000), v: bounded(0, 10000) }),
        }),
      ),
    }),
  ),
});
const projection = z.strictObject({
  ...scope,
  privacyClass: z.literal("public_scene"),
  compatibility: connectionSchemas.Compatibility,
  revision,
  simulationTime: revision,
  weather,
  hierarchy: z.array(space),
  frames: z.array(frame),
  entities: z.array(entity),
  interactions: z.array(interaction),
  feedCursor: text,
  audienceHash: text,
  privateCognition: z.array(cognition).optional(),
  pack: pack.optional(),
  routes: z.array(route).optional(),
  movements: z.array(movement).optional(),
  activities: z.array(activity).optional(),
  surfaces: surfaces.optional(),
});
const op = (name, fields) => z.strictObject({ op: z.literal(name), ...fields });
const operation = z.union([
  op("upsert_entity", { entity }),
  op("remove_entity", { objectId: id }),
  op("upsert_frame", { frame }),
  op("remove_frame", { frameId: id }),
  op("set_clock", { simulationTime: revision }),
  op("set_weather", { weather }),
  op("upsert_space", { space }),
  op("remove_space", { spaceId: id }),
  op("upsert_interaction", { interaction }),
  op("remove_interaction", { objectId: id }),
  op("set_feed_cursor", { feedCursor: text }),
  op("set_compatibility", { compatibility: connectionSchemas.Compatibility }),
  op("set_private_cognition", { entries: z.array(cognition) }),
  op("set_pack", { pack }),
  op("set_routes", { routes: z.array(route) }),
  op("set_movements", { movements: z.array(movement) }),
  op("set_activities", { activities: z.array(activity) }),
  op("set_surfaces", { surfaces: surfaces.nullable() }),
]);
const patch = z.strictObject({
  fromRevision: revision,
  toRevision: revision,
  operations: z.array(operation),
  sourceEventIds: z.array(id),
  audienceHash: text,
});
// Calendar validity and nanosecond ordering are semantic checks in the SDK.
const timestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u);
const traceparent = z
  .string()
  .regex(/^(?!ff)[0-9a-f]{2}-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/u);
const cue = z.strictObject({
  kind: z.enum([
    "footstep",
    "splash",
    "particle",
    "sound",
    "emote",
    "hover_hint",
    "animation_transition",
  ]),
  objectId: id,
  pose: browserSchemas.LivingPose.optional(),
  sourceEventId: id.optional(),
  reference: text,
  expiresAt: timestamp,
  dedupeKey: text,
});
const metadata = z.strictObject({
  principalId: id,
  acknowledgedRevision: revision.nullable(),
  connectionVersion: integer.min(0),
});
const envelope = {
  ...scope,
  protocolVersion: z.literal(SCENE_PROTOCOL_VERSION),
  messageId: text,
  sentAt: timestamp,
  traceparent: traceparent.optional(),
};
const snapshotMessage = z.strictObject({
  ...envelope,
  lane: z.literal("projection"),
  type: z.literal("snapshot"),
  projectionRevision: revision,
  payload: projection,
});
const patchMessage = z.strictObject({
  ...envelope,
  lane: z.literal("projection"),
  type: z.literal("patch"),
  projectionRevision: revision,
  payload: patch,
});
const cueMessage = z.strictObject({
  ...envelope,
  lane: z.literal("transient"),
  type: z.literal("cue"),
  projectionRevision: revision.optional(),
  payload: cue,
});
const operatorMessage = z.strictObject({
  ...envelope,
  lane: z.literal("operator"),
  type: z.literal("connections"),
  projectionRevision: revision.optional(),
  payload: z.strictObject({ connections: z.array(metadata) }),
});
export const projectionSchemas = {
  SceneEnvelope: z.strictObject({
    ...envelope,
    lane: z.enum(["projection", "transient", "operator"]),
    type: text,
    projectionRevision: revision.optional(),
    payload: z.unknown(),
  }),
  SceneSurfaces: surfaces,
  SceneSurfaceHost: surfaceHost,
  SceneProjection: projection,
  ScenePatch: patch,
  ScenePatchOperation: operation,
  SceneAudience: z.strictObject({ kind: z.literal("observer"), hash: text, spaceIds: z.array(id) }),
  ScenePack: pack,
  SceneRoute: route,
  SceneMovement: movement,
  SceneActivity: activity,
  ScenePrivateCognition: cognition,
  VisibleSpace: space,
  SceneTransientCue: cue,
  SceneConnectionMetadata: metadata,
  SceneSnapshotMessage: snapshotMessage,
  ScenePatchMessage: patchMessage,
  SceneCueMessage: cueMessage,
  SceneOperatorMessage: operatorMessage,
};
