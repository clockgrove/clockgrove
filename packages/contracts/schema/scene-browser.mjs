import { z } from "zod";
import { connectionSchemas } from "./scene-connection.mjs";
import { interactionSchemas } from "./scene-interactions.mjs";

const scope = connectionSchemas.TicketRequest;
const text = z.string().min(1);
const id = z.string().regex(/^\S(?:[\s\S]*\S)?$/u);
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const entity = z.strictObject({ id: text, label: text, description: text });
const scene = z.strictObject({
  ...scope.shape,
  version: z.literal(1),
  privacyClass: z.literal("public_scene"),
  revision: integer,
  title: text,
  entities: z.array(entity),
});
const revision = z.string().regex(/^(?:0|[1-9][0-9]*)$/u);
const decimal = z.string().regex(/^(?:0|-?[1-9][0-9]*)$/u);
const positive = integer.min(1);
const vector = z.array(decimal);
const pose = z.strictObject({ frameId: id, frameVersion: positive, coordinates: vector });
const livingEntity = z.strictObject({
  objectId: id,
  archetypeId: text,
  pose,
  physics: z
    .strictObject({
      movable: z.boolean(),
      mass: positive,
      material: id.max(512),
      shape: z.enum(["box", "sphere", "capsule"]),
      breakable: z.boolean(),
      friction: z.number().min(0).max(2),
      restitution: z.number().min(0).max(1),
    })
    .optional(),
  presentation: z.strictObject({ kind: z.literal("placeholder"), label: text }),
});
// Pack names follow the kernel environment policy.
const environmentName = id.max(512);
const environment = z.strictObject({
  phase: environmentName,
  lightBand: environmentName,
  temperatureBand: environmentName,
  dayLengthMs: z.string().regex(/^[1-9][0-9]*$/u),
  timeOfDayMs: revision,
});
const weather = z.strictObject({
  rainIntensity: integer.max(10000),
  environment: environment.optional(),
});
const frame = z.strictObject({
  frameId: id,
  version: positive,
  dimensions: z.union([z.literal(2), z.literal(3)]),
  unit: z.strictObject({
    name: z.enum(["centimeter", "centimetre", "meter", "metre", "millimeter", "millimetre"]),
    fractionalDigits: integer.max(18),
  }),
  axes: z.strictObject({ axes: z.array(z.strictObject({ name: text, positiveDirection: text })) }),
  origin: vector,
  gravity: z.strictObject({ kind: z.literal("constant-vector"), vector }),
  parentFrameId: id.optional(),
  parentTransform: z
    .strictObject({ version: positive, translation: vector, basis: z.array(vector) })
    .optional(),
});
const mode = z.union([
  z.strictObject({ mode: z.literal("active"), reason: z.null() }),
  z.strictObject({
    mode: z.enum(["restricted", "read_only", "paused"]),
    reason: z
      .string()
      .regex(/^[a-z0-9_]{1,64}$/u)
      .nullable(),
  }),
]);
export const browserSchemas = {
  LivingFrame: frame,
  LivingPose: pose,
  LivingEntity: livingEntity,
  LivingWeather: weather,
  LivingScene: z.strictObject({
    ...scope.shape,
    version: z.literal(1),
    privacyClass: z.literal("public_scene"),
    revision,
    simulationTime: revision,
    weather,
    frames: z.array(frame),
    entities: z.array(livingEntity),
  }),
  WorldModeState: mode,
  WorldStatus: z.strictObject({
    ...scope.shape,
    version: z.literal(1),
    privacyClass: z.literal("public_scene"),
    revision,
    clock: z.strictObject({
      simulationTime: revision,
      runState: z.enum(["running", "paused"]),
      speed: positive,
      placeSpeedPercent: positive.optional(),
      dayLengthMs: revision.nullable(),
      day: revision.nullable(),
      timeOfDayMs: revision.nullable(),
    }),
    feed: z.array(
      z.strictObject({
        ...interactionSchemas.FeedSummary.shape,
        category: z.enum([
          "weather",
          "routine",
          "wellbeing",
          "growth",
          "movement",
          "portal",
          "resource",
          "lifecycle",
          "object",
        ]),
        objectId: id.nullable(),
      }),
    ),
    mode: mode.optional(),
  }),
  BrowserScope: scope,
  ObservationRequest: z.strictObject({ ...scope.shape, version: z.literal(1) }),
  WorldDirectoryRequest: z.strictObject({ version: z.literal(1) }),
  WorldDirectory: z.strictObject({
    version: z.literal(1),
    entries: z.array(z.strictObject({ ...scope.shape, worldLabel: text, spaceLabel: text })),
  }),
  WorldReadiness: z.union([
    z.strictObject({ version: z.literal(1), readiness: z.literal("ready") }),
    z.strictObject({
      error: z.literal("world_not_ready"),
      readiness: z.enum(["provisioning", "failed"]),
    }),
  ]),
  DiagnosticSceneProjection: scene,
  ProjectionConnect: z.strictObject({
    ...scope.shape,
    version: z.literal(1),
    type: z.literal("connect"),
    correlationId: id,
    resumeRevision: integer.nullable(),
  }),
  ProjectionMessage: z.union([
    z.strictObject({
      version: z.literal(1),
      type: z.literal("snapshot"),
      correlationId: id,
      scene,
    }),
    z.strictObject({
      version: z.literal(1),
      type: z.literal("patch"),
      correlationId: id,
      scope,
      fromRevision: integer,
      revision: integer,
      entities: z.array(entity),
    }),
    z.strictObject({ version: z.literal(1), type: z.literal("unavailable"), correlationId: id }),
  ]),
};
