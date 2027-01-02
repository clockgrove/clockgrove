import {
  decodeOpaqueId,
  MAX_CONVERSATION_TEXT_OCTETS,
  type ObjectId,
  type PartitionId,
  type PrivacyCeiling,
  type SimTimeMs,
  type TenantId,
  type TimelineId,
  VOICE_MODES,
  type WorldId,
} from "@clockgrove/contracts";
import { z } from "zod";
import {
  fixedPoint,
  type SemanticPose,
  type SpatialFrame,
  validateSpatialBinding,
} from "../../spatial.js";
import type { WorldNeeds } from "../../world.js";
import { MATERIAL_CLASS_NAMES } from "./surface.js";

export interface CanonicalCodec<T> {
  encode(value: T): string;
  decode(canonical: string): T;
}

export interface ComponentSnapshot<T = unknown> {
  readonly type: string;
  readonly version: number;
  readonly state: T;
}

export interface DomainIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface ComponentValidationContext {
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly objectId: ObjectId;
  /** The enclosing world partition, when the caller knows it; Portal refuses other partitions. */
  readonly partitionId?: PartitionId;
  readonly simulationTime: SimTimeMs;
  readonly spatialFrames: readonly SpatialFrame[];
  readonly expectedArchetype?: PinnedReference;
  readonly expectedTraits?: readonly PinnedReference[];
}

export interface AccessPolicy {
  readonly privacyCeiling: PrivacyCeiling;
}

const MAX_TIME = (1n << 63n) - 1n;
const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;
const name = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const positiveVersion = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const quantity = z
  .number()
  .int()
  .min(0)
  .max(10_000)
  .refine((value) => !Object.is(value, -0));
const time = z
  .bigint()
  .min(0n)
  .max(MAX_TIME)
  .transform((value) => value as SimTimeMs);
const wetnessRemainder = z
  .bigint()
  .min(0n)
  .max(MAX_TIME * 100_000_000n - 1n);
const coordinate = z
  .bigint()
  .refine((value) => value.toString().length <= 256)
  .transform(fixedPoint);
const decimal = z
  .string()
  .max(256)
  .regex(/^(?:0|-?[1-9][0-9]*)$/u)
  .transform(BigInt);

function id<Name extends string>(brand: Name) {
  return z
    .string()
    .min(1)
    .refine((value) => value.trim() === value)
    .transform((value) => decodeOpaqueId(value, brand));
}

const reference = z.strictObject({ id: name, version: positiveVersion }).readonly();
export type PinnedReference = z.infer<typeof reference>;
const compareReference = (left: PinnedReference, right: PinnedReference): number =>
  compareText(left.id, right.id) || left.version - right.version;
const traits = z
  .array(reference)
  .max(10_000)
  .refine(
    (values) => new Set(values.map((value) => value.id)).size === values.length,
    "duplicate trait identity",
  )
  .transform((values) => values.sort(compareReference))
  .readonly();
const aliases = z
  .array(name)
  .max(10_000)
  .refine((values) => new Set(values).size === values.length, "duplicate alias")
  .transform((values) => values.sort(compareText))
  .readonly();

// Inspect data descriptors before Zod reads values. Do not invoke accessors or freeze caller data.
function assertData(value: unknown, path = "state", ancestors = new Set<object>()): void {
  if (value === null || typeof value !== "object") return;
  if (ancestors.has(value)) throw new TypeError(`${path}: cyclic data`);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (
    Array.isArray(value)
      ? prototype !== Array.prototype
      : prototype !== Object.prototype && prototype !== null
  )
    throw new TypeError(`${path}: expected plain data`);
  ancestors.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === "length") continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (
      typeof key !== "string" ||
      !("value" in descriptor) ||
      !descriptor.enumerable ||
      descriptor.value === undefined
    )
      throw new TypeError(`${path}: expected defined enumerable data fields`);
    if (Array.isArray(value) && !/^(?:0|[1-9][0-9]*)$/u.test(key))
      throw new TypeError(`${path}: unknown array field`);
    assertData(descriptor.value, `${path}.${key}`, ancestors);
  }
  ancestors.delete(value);
}

function dataSchema<S extends z.ZodType>(schema: S) {
  return z.preprocess((value) => {
    assertData(value);
    return value;
  }, schema);
}

const personalityPlaces = z
  .array(name.pipe(id("ObjectId")))
  .max(10_000)
  .refine((values) => new Set(values).size === values.length, "duplicate personality place")
  .transform((values) => values.sort(compareText))
  .readonly();

/** Pack-authored dispositions; consumers treat an absent component as neutral. */
// package-export
export const personalitySchema = dataSchema(
  z
    .strictObject({
      traits: aliases,
      preferences: personalityPlaces,
      aversions: personalityPlaces,
      communicationStyle: name,
    })
    .readonly(),
);
// package-export
export type PersonalityState = z.infer<typeof personalitySchema>;

// package-export
export const identitySchema = dataSchema(
  z
    .strictObject({
      objectId: id("ObjectId"),
      displayName: name,
      aliases,
      owner: id("PrincipalId").optional(),
    })
    .readonly(),
);
// package-export
export type IdentityState = z.infer<typeof identitySchema>;
// package-export
export const archetypeSchema = dataSchema(
  z.strictObject({ archetype: reference, traits }).readonly(),
);
// package-export
export type ArchetypeState = z.infer<typeof archetypeSchema>;

function spatialShape<C extends z.ZodType<ReturnType<typeof fixedPoint>>>(scalar: C) {
  return z
    .strictObject({
      spaceId: id("SpaceId"),
      pose: z
        .strictObject({
          frameId: id("SpatialFrameId"),
          frameVersion: positiveVersion,
          coordinates: z
            .union([z.tuple([scalar, scalar]), z.tuple([scalar, scalar, scalar])])
            .readonly(),
        })
        .readonly(),
      locationId: id("ObjectId").optional(),
    })
    .readonly();
}
// package-export
export const spatialTransformSchema = dataSchema(spatialShape(coordinate));
// package-export
export type SpatialTransformState = z.infer<typeof spatialTransformSchema>;

function needsShape<T extends z.ZodType<SimTimeMs>, W extends z.ZodType<bigint>>(t: T, w: W) {
  const positive = z.number().int().min(1).max(10000);
  const meter = z
    .strictObject({
      name,
      value: quantity,
      remainder: w,
      perInterval: quantity,
      urgent: positive.optional(),
      harm: positive.optional(),
      weight: quantity.optional(),
      relief: z.enum(["food", "water", "rest", "shelter"]).optional(),
      reliefPerUnit: positive.optional(),
      rain: z.boolean().optional(),
      dryingPerInterval: quantity.optional(),
    })
    .refine(
      (m) => Boolean(m.relief && m.relief !== "shelter") === (m.reliefPerUnit !== undefined),
      "consumption and rest require reliefPerUnit",
    );
  return z.strictObject({
    integratedAt: t,
    meters: z
      .array(meter)
      // At most half of the advance event budget per actor at the actor limit
      // (409600 / 12800), leaving room for integration and other crossings.
      .max(16)
      .refine((ms) => new Set(ms.map((m) => m.name)).size === ms.length, "duplicate need name"),
  });
}
// package-export
export const needsSchema = dataSchema(needsShape(time, wetnessRemainder));
// package-export
export type NeedsState = z.infer<typeof needsSchema>;
// package-export
export const weatherExposureSchema = dataSchema(
  z.strictObject({ rainProtection: quantity }).readonly(),
);
// package-export
export type WeatherExposureState = z.infer<typeof weatherExposureSchema>;
const nonnegativeRadius = coordinate.refine((value) => value >= 0n);
function shelterShape<C extends z.ZodType<ReturnType<typeof fixedPoint>>>(radius: C) {
  return z.strictObject({ rainProtection: quantity, coverRadius: radius.optional() }).readonly();
}
/** An object that others may shelter at; `coverRadius` widens "at its coordinates" to a disc/ball. */
// package-export
export const shelterSchema = dataSchema(shelterShape(nonnegativeRadius));
// package-export
export type ShelterState = z.infer<typeof shelterSchema>;

function obstacleShape<C extends z.ZodType<ReturnType<typeof fixedPoint>>>(radius: C) {
  return z.strictObject({ blockingRadius: radius }).readonly();
}
/** Walking routes must clear this radius around the object's pose. */
// package-export
export const obstacleSchema = dataSchema(obstacleShape(nonnegativeRadius));
// package-export
export type ObstacleState = z.infer<typeof obstacleSchema>;

/** Material units are exact safe integers; aggregate totals use bigint. */
// package-export
export const materialQuantitySchema = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER)
  .refine((value) => !Object.is(value, -0));
/** Pack numbers are safe integers, so surface coefficients are thousandths. */
function surfaceMilli(max: number) {
  return z
    .number()
    .int()
    .min(0)
    .max(max)
    .refine((value) => !Object.is(value, -0));
}
// package-export
export const physicsSchema = dataSchema(
  z
    .strictObject({
      movable: z.boolean(),
      mass: materialQuantitySchema.refine((grams) => grams > 0),
      material: name,
      shape: z.enum(["box", "sphere", "capsule"]),
      breakable: z.boolean(),
      surface: z
        .union([
          z.enum(MATERIAL_CLASS_NAMES),
          z
            .strictObject({
              frictionMilli: surfaceMilli(2000),
              restitutionMilli: surfaceMilli(1000),
            })
            .readonly(),
        ])
        .optional(),
    })
    .readonly(),
);
// package-export
export type PhysicsState = z.infer<typeof physicsSchema>;

/** The kinds every world has; a pack declares the rest ([amounts](../../../docs/amounts.md)). */
// package-export
export const RESOURCE_KINDS = Object.freeze(["food", "water"] as const);
/** The name of a kind of stuff or creature; which names a world has is its policy's to say. */
// package-export
export const resourceKindSchema = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u);
// package-export
export const containmentSchema = dataSchema(
  z
    .strictObject({
      kind: z.enum(["object", "persona-inventory"]),
      capacity: materialQuantitySchema.refine((value) => value > 0),
      containerId: id("ObjectId").optional(),
    })
    .readonly(),
);
// package-export
export type ContainmentState = z.infer<typeof containmentSchema>;
const rating = z.int().min(0).max(10);
export const battleConditionSchema = z
  .strictObject({
    tiredness: rating,
    supplies: rating,
    position: z
      .strictObject({ spaceId: name, ground: rating, cover: rating })
      .readonly()
      .optional(),
    fledFrom: name.optional(),
    surrendered: z.literal(true).optional(),
  })
  .readonly();

// package-export
export const resourceSchema = dataSchema(
  z
    .strictObject({
      kind: resourceKindSchema,
      quantity: materialQuantitySchema,
      capacity: materialQuantitySchema.refine((n) => n > 0).optional(),
      battle: battleConditionSchema.optional(),
      lowReported: z.literal(true).optional(),
      lightNotices: z
        .strictObject({ lowAt: materialQuantitySchema.refine((n) => n > 0), low: name, out: name })
        .readonly()
        .optional(),
    })
    .refine(
      ({ quantity, capacity }) => capacity === undefined || quantity <= capacity,
      "over capacity",
    )
    .readonly(),
);
// package-export
export type ResourceState = z.infer<typeof resourceSchema>;
// package-export
export const lifecycleSchema = dataSchema(
  z
    .strictObject({
      status: z.enum(["active", "retired", "dead"]),
    })
    .readonly(),
);
// package-export as LifecycleComponentState
export type LifecycleState = z.infer<typeof lifecycleSchema>;

/**
 * A portal endpoint names a place of the enclosing partition: an anchor or a region. `worldId`
 * and `partitionId` are optional; when present they must name the enclosing world and partition,
 * because version 1 never crosses worlds or partitions (cross-space transfer is not built).
 */
const portalScope = {
  worldId: id("WorldId").optional(),
  partitionId: id("PartitionId").optional(),
};
const portalEndpoint = z.union([
  z.strictObject({ kind: z.literal("anchor"), anchorId: name, ...portalScope }).readonly(),
  z.strictObject({ kind: z.literal("region"), regionId: name, ...portalScope }).readonly(),
]);
// package-export
export const PORTAL_STATUSES = Object.freeze(["open", "closed"] as const);
// package-export
export const portalSchema = dataSchema(
  z
    .strictObject({
      status: z.enum(PORTAL_STATUSES),
      endpoints: z.tuple([portalEndpoint, portalEndpoint]).readonly(),
    })
    .readonly(),
);
// package-export
export type PortalState = z.infer<typeof portalSchema>;
// package-export
export type PortalEndpoint = PortalState["endpoints"][number];

export const conversationModeSchema = dataSchema(
  z
    .strictObject({
      mode: z.enum(VOICE_MODES),
      scriptedLines: z
        .array(
          z
            .string()
            .min(1)
            .refine(
              (line) => new TextEncoder().encode(line).length <= MAX_CONVERSATION_TEXT_OCTETS,
              "scripted line exceeds the conversation text bound",
            ),
        )
        .min(1)
        .max(10_000)
        .readonly()
        .optional(),
    })
    .readonly(),
);
export type ConversationModeState = z.infer<typeof conversationModeSchema>;

/** Authored scripts answer a matching cue, or their first line for other Talk inputs. */
// package-export
export function scriptedConversationAnswer(lines: readonly string[] | undefined, question: string) {
  return lines?.includes(question) ? question : lines?.[0];
}

/** The place id of an endpoint, whichever kind it is. */
// package-export
export function portalPlaceId(endpoint: PortalEndpoint): string {
  return endpoint.kind === "anchor" ? endpoint.anchorId : endpoint.regionId;
}

/**
 * Scope and self-link issues of a portal, without consulting places: `cross-world` and
 * `cross-partition` at `<path>.endpoints[i].worldId|partitionId`, `self-link` at
 * `<path>.endpoints[1]`. Unknown places are checked against the partition state
 * (`validatePortals`), which the component context does not carry.
 */
// package-export
export function portalScopeIssues(
  portal: PortalState,
  scope: { readonly worldId: string; readonly partitionId?: string | undefined },
  path: string,
): DomainIssue[] {
  const issues: DomainIssue[] = [];
  portal.endpoints.forEach((endpoint, index) => {
    if (endpoint.worldId !== undefined && endpoint.worldId !== scope.worldId)
      issues.push(
        issue(
          "cross-world",
          `${path}.endpoints[${index}].worldId`,
          "a portal joins places of its own world",
        ),
      );
    if (
      endpoint.partitionId !== undefined &&
      scope.partitionId !== undefined &&
      endpoint.partitionId !== scope.partitionId
    )
      issues.push(
        issue(
          "cross-partition",
          `${path}.endpoints[${index}].partitionId`,
          "a portal joins places of its own partition",
        ),
      );
  });
  const [first, second] = portal.endpoints;
  if (first.kind === second.kind && portalPlaceId(first) === portalPlaceId(second))
    issues.push(issue("self-link", `${path}.endpoints[1]`, "a portal joins two distinct places"));
  return issues;
}

function issue(code: string, path: string, message: string): DomainIssue {
  return { code, path, message };
}

// Each catalog builds its registrations again; one envelope schema per type and wire schema is
// shared by all of them, so Zod compiles it once.
const envelopes = new WeakMap<z.ZodType, Map<string, z.ZodType>>();

function envelopeSchema<T>(
  type: string,
  wireSchema: z.ZodType<T>,
): z.ZodType<{ type: string; version: 1; state: T }> {
  let byType = envelopes.get(wireSchema);
  if (byType === undefined) {
    byType = new Map();
    envelopes.set(wireSchema, byType);
  }
  let schema = byType.get(type);
  if (schema === undefined) {
    schema = z.strictObject({ type: z.literal(type), version: z.literal(1), state: wireSchema });
    byType.set(type, schema);
  }
  return schema as z.ZodType<{ type: string; version: 1; state: T }>;
}

function registration<T>(
  type: string,
  schema: z.ZodType<T>,
  wireSchema: z.ZodType<T>,
  invariants: (value: T, context: ComponentValidationContext) => DomainIssue[],
) {
  const encode = (value: T): string =>
    JSON.stringify({ type, version: 1, state: schema.parse(value) }, (_key, item: unknown) =>
      typeof item === "bigint" ? item.toString() : item,
    );
  const canonicalCodec: CanonicalCodec<T> = Object.freeze({
    encode,
    decode(canonical: string): T {
      const envelope = envelopeSchema(type, wireSchema).parse(JSON.parse(canonical));
      if (encode(envelope.state) !== canonical)
        throw new TypeError("canonical: noncanonical component encoding");
      return envelope.state;
    },
  });
  return Object.freeze({
    type,
    version: 1 as const,
    schema,
    canonicalCodec,
    validateState(value: T, context: ComponentValidationContext): DomainIssue[] {
      let parsed: T;
      try {
        parsed = schema.parse(value);
      } catch (error) {
        if (error instanceof z.ZodError)
          return error.issues.map((entry) =>
            issue(
              "invalid-state",
              entry.path.length ? `state.${entry.path.join(".")}` : "state",
              entry.message,
            ),
          );
        return [
          issue("invalid-state", "state", error instanceof Error ? error.message : "invalid data"),
        ];
      }
      return invariants(parsed, context);
    },
    privacyClass: "public_scene" as const,
    redact(value: T, access: AccessPolicy): T | null {
      return access.privacyCeiling.allowedCategories.includes("public_scene")
        ? schema.parse(value)
        : null;
    },
  });
}

// Canonical encodings carry bigints as decimal text; these read them back.
export const spatialTransformWireSchema = dataSchema(spatialShape(decimal.pipe(coordinate)));
export const needsWireSchema = dataSchema(
  needsShape(decimal.pipe(time), decimal.pipe(wetnessRemainder)),
);
const shelterWireSchema = dataSchema(shelterShape(decimal.pipe(nonnegativeRadius)));
const obstacleWireSchema = dataSchema(obstacleShape(decimal.pipe(nonnegativeRadius)));

// package-export
export function createInitialComponentCatalog() {
  const identity = registration(
    "clockgrove.identity",
    identitySchema,
    identitySchema,
    (value, context) =>
      value.objectId === context.objectId
        ? []
        : [issue("identity-mismatch", "state.objectId", "does not match the context object")],
  );
  const archetype = registration(
    "clockgrove.archetype",
    archetypeSchema,
    archetypeSchema,
    (value, context) => {
      const issues: DomainIssue[] = [];
      if (
        context.expectedArchetype !== undefined &&
        compareReference(value.archetype, context.expectedArchetype) !== 0
      )
        issues.push(
          issue(
            "identity-mismatch",
            "state.archetype",
            "does not match the expected archetype pin",
          ),
        );
      if (context.expectedTraits !== undefined) {
        const expected = [...context.expectedTraits].sort(compareReference);
        if (
          expected.length !== value.traits.length ||
          expected.some((pin, index) => compareReference(pin, value.traits[index]!) !== 0)
        )
          issues.push(
            issue("identity-mismatch", "state.traits", "does not match the expected trait pins"),
          );
      }
      return issues;
    },
  );
  const spatialTransform = registration(
    "clockgrove.spatial-transform",
    spatialTransformSchema,
    spatialTransformWireSchema,
    (value, context) => {
      const frame = context.spatialFrames.find(
        (candidate) => candidate.frameId === value.pose.frameId,
      );
      if (frame === undefined || frame.version !== value.pose.frameVersion)
        return [
          issue("scope-mismatch", "state.pose", "does not reference a declared frame version"),
        ];
      try {
        validateSpatialBinding(frame, {
          identity: { objectId: context.objectId },
          pose: value.pose satisfies SemanticPose,
        });
      } catch (error) {
        return [
          issue(
            "invalid-state",
            "state.pose",
            error instanceof Error ? error.message : "invalid spatial binding",
          ),
        ];
      }
      return [];
    },
  );
  const needs = registration("clockgrove.actor", needsSchema, needsWireSchema, (value, context) => {
    const needs: WorldNeeds = value;
    if (
      typeof context.simulationTime !== "bigint" ||
      context.simulationTime < 0n ||
      context.simulationTime > MAX_TIME
    )
      return [
        issue(
          "invalid-state",
          "context.simulationTime",
          "must be nonnegative signed-64-bit simulation milliseconds",
        ),
      ];
    return needs.integratedAt > context.simulationTime
      ? [
          issue(
            "invalid-state",
            "state.integratedAt",
            "must not exceed the context simulation time",
          ),
        ]
      : [];
  });
  const weatherExposure = registration(
    "clockgrove.weather-exposure",
    weatherExposureSchema,
    weatherExposureSchema,
    () => [],
  );
  const shelter = registration("clockgrove.shelter", shelterSchema, shelterWireSchema, () => []);
  const containment = registration(
    "clockgrove.containment",
    containmentSchema,
    containmentSchema,
    (value, context) =>
      value.containerId === context.objectId
        ? [issue("invalid-state", "state.containerId", "object cannot contain itself")]
        : [],
  );
  const resource = registration("clockgrove.resource", resourceSchema, resourceSchema, () => []);
  const lifecycle = registration(
    "clockgrove.lifecycle",
    lifecycleSchema,
    lifecycleSchema,
    () => [],
  );
  const portal = registration("clockgrove.portal", portalSchema, portalSchema, (value, context) =>
    portalScopeIssues(value, context, "state"),
  );
  const conversationMode = registration(
    "clockgrove.conversation-mode",
    conversationModeSchema,
    conversationModeSchema,
    () => [],
  );
  const personality = registration(
    "clockgrove.personality",
    personalitySchema,
    personalitySchema,
    () => [],
  );
  const obstacle = registration(
    "clockgrove.obstacle",
    obstacleSchema,
    obstacleWireSchema,
    () => [],
  );
  const physics = registration("clockgrove.physics", physicsSchema, physicsSchema, () => []);
  return Object.freeze([
    identity,
    archetype,
    spatialTransform,
    needs,
    weatherExposure,
    containment,
    resource,
    lifecycle,
    portal,
    conversationMode,
    shelter,
    personality,
    obstacle,
    physics,
  ] as const);
}
