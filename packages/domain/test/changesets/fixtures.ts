// Hand-authored changesets for the Wave 7 plan's scenarios (§18), against one small base world.
import { z } from "zod";
import {
  type ChangesetValidationInput,
  createCanonicalCodec,
  createInitialComponentRegistry,
  createWorldState,
} from "../../src/index.js";

const frame = { frameId: "frame.ground", frameVersion: 1 };
const groundFrame = {
  frameId: "frame.ground",
  version: 1,
  dimensions: 2,
  unit: { name: "millimetre", fractionalDigits: 0 },
  axes: {
    axes: [
      { name: "x", positiveDirection: "east" },
      { name: "y", positiveDirection: "north" },
    ],
  },
  origin: [0n, 0n],
  gravity: { kind: "constant-vector", vector: [0n, -9800n] },
};
const rect = (regionId: string, x: bigint, y: bigint, size: bigint) => ({
  regionId,
  version: 1,
  ...frame,
  shape: { kind: "rectangle", min: [x, y], max: [x + size, y + size] },
});
const entity = (objectId: string, spaceId: string, archetypeId: string, locationId?: string) => ({
  objectId,
  spaceId,
  archetypeId,
  pose: { ...frame, coordinates: [0n, 0n] },
  ...(locationId === undefined ? {} : { locationId }),
});

// A real WorldState: createWorldState validates it as the domain does any base. Plain data goes in
// `as never` for the branded ID and fixed-point types, as the kernel's spatial scenarios do.
export const world = createWorldState({
  schemaVersion: 1,
  tenantId: "tenant-1",
  worldId: "world-1",
  timelineId: "timeline-live",
  partitionId: "partition-a",
  revision: 41n,
  simulationTime: 120_000n,
  weather: { rainIntensity: 0 },
  spatialFrames: [groundFrame],
  spatialRegions: [
    rect("meadow", 0n, 0n, 100n),
    rect("street", 100n, 0n, 40n),
    rect("hollow", 0n, 100n, 50n),
  ],
  entities: [
    { ...entity("den-1", "meadow", "pack.den@1"), shelter: { rainProtection: 8000 } },
    entity("fox-1", "meadow", "pack.fox@1", "den-1"),
    entity("elder-1", "meadow", "pack.fox@1"),
  ],
} as never);

export const heads = [
  { partitionId: "partition-a", revision: 41n },
  { partitionId: "partition-b", revision: 7n },
];

const register = (type: string, schema: z.ZodType<unknown>) => ({
  type,
  version: 1,
  schema,
  canonicalCodec: createCanonicalCodec(type, 1, schema),
  validateState: () => [],
  redact: (value: unknown) => value,
});
/** The production registry plus the pack's own types; a keypad's fields are its data, not code. */
const components = createInitialComponentRegistry();
components.register(register("pack.water", z.strictObject({ level: z.int() })));
components.register(
  register(
    "pack.keypad",
    z.strictObject({
      code: z.string().optional(),
      password: z.string().optional(),
      secret: z.string().optional(),
      prizeToken: z.int().optional(),
    }),
  ),
);
// A free record kept as authored (z.record would drop a `__proto__` key).
components.register(
  register(
    "pack.notes",
    z.custom<Record<string, unknown>>(
      (v) => typeof v === "object" && v !== null && !Array.isArray(v),
    ),
  ),
);
/** A non-strict object strips undeclared keys; a union nests its branches' issues. */
components.register(register("pack.gauge", z.object({ level: z.int() })));
components.register(
  register(
    "pack.door",
    z.strictObject({
      ends: z.array(
        z.union([
          z.strictObject({ kind: z.literal("anchor"), anchorId: z.string() }),
          z.strictObject({ kind: z.literal("region"), regionId: z.string() }),
        ]),
      ),
    }),
  ),
);

export const input: ChangesetValidationInput = {
  world,
  heads,
  components,
  pack: {
    archetypes: ["pack.den@1", "pack.fox@1", "pack.pond@1"],
    componentTypes: [
      "pack.water@1",
      "pack.keypad@1",
      "pack.notes@1",
      "pack.gauge@1",
      "pack.door@1",
      "pack.lamp@1",
    ],
    relationshipKinds: ["pack.kin"],
    assets: ["asset.pond-still"],
    policies: ["pack.successor-eldest@1", "pack.successor-youngest@1"],
    components: [],
    relationships: [],
    rules: [],
    schedules: [],
    assetBindings: [],
    policySlots: ["lifecycle.successor"],
  },
  commands: [
    { type: "world.notify", version: 1 },
    { type: "bell.ring", version: 1 },
    { type: "chime.ring", version: 1 },
  ],
  commandEffects: [
    { type: "world.notify", version: 1, emits: [], moves: false, quantities: [] },
    {
      type: "bell.ring",
      version: 1,
      emits: [{ eventType: "bell.rang", eventVersion: 1 }],
      moves: false,
      quantities: [],
    },
    {
      type: "chime.ring",
      version: 1,
      emits: [{ eventType: "chime.rang", eventVersion: 1 }],
      moves: false,
      quantities: [],
    },
  ],
};

const grants = (...names: string[]) => names.map((grant) => ({ grant: `world.author.${grant}` }));

function changeset<R extends Record<string, unknown>>(
  changesetId: string,
  intentSummary: string,
  rest: R,
) {
  const defaults = {
    changesetId,
    source: { kind: "hand-authored", authorRef: "creator-1" },
    base: { timelineId: "timeline-live", heads },
    intentSummary,
    assumptions: [] as unknown[],
    questions: [] as unknown[],
    expectedEffects: [] as unknown[],
    risks: [] as unknown[],
    compiler: { name: "hand", version: "1" },
  };
  return { ...defaults, ...rest } as Omit<typeof defaults, keyof R> & R;
}

const rule = (id: string, trigger: unknown, commandType: string) => ({
  schemaVersion: 1,
  id,
  version: 1,
  trigger,
  bindings: [],
  condition: null,
  intents: [{ commandType, commandVersion: 1, payload: {} }],
  budget: { maxFanout: 1, maxDepth: 2, cooldownMs: 1000n },
});

export const addPond = changeset("cs.add-pond", "Add a small pond to the meadow.", {
  assumptions: [{ id: "a1", text: "The pond starts full." }],
  questions: [
    {
      id: "q-size",
      text: "How large is the pond?",
      options: [
        { id: "small", label: "Small" },
        { id: "large", label: "Large" },
      ],
      answer: { optionId: "small", note: null },
    },
  ],
  // Authored out of canonical order: normalization sorts them.
  operations: [
    {
      opId: "op-4",
      action: "seed",
      kind: "resource",
      entityId: { symbol: "pond" },
      quantity: 500n,
    },
    {
      opId: "op-3",
      action: "create",
      target: "asset-binding",
      id: "binding.pond",
      symbol: null,
      subjectId: { symbol: "pond" },
      assetId: "asset.pond-still",
    },
    {
      opId: "op-2",
      action: "create",
      target: "entity",
      id: "pond-1",
      symbol: "pond",
      archetypeId: "pack.pond@1",
      spaceId: { symbol: "pond-area" },
      locationId: null,
    },
    {
      opId: "op-1",
      action: "create",
      target: "space",
      id: "pond-area",
      symbol: "pond-area",
      region: {
        regionId: "pond-area",
        version: 1,
        ...frame,
        shape: { kind: "circle", center: [50n, 50n], radius: 10n },
        parent: { regionId: "meadow", version: 1 },
      },
    },
  ],
  requiredGrants: grants("entities", "spaces", "resources", "assets"),
  expectedEffects: [
    { id: "e1", summary: "Animals can drink at the pond.", operationIds: ["op-4"] },
  ],
  risks: [{ id: "r1", level: "low", summary: "Traffic paths may bend around the pond." }],
});

export const streetSafety = changeset("cs.street-safety", "Warn when a fox enters the street.", {
  operations: [
    {
      opId: "op-1",
      action: "create",
      target: "rule",
      id: "pack.street-safety",
      symbol: null,
      rule: rule(
        "pack.street-safety",
        {
          kind: "geofence",
          regionId: "street",
          transition: "entered",
          objectId: null,
        },
        "world.notify",
      ),
    },
  ],
  requiredGrants: grants("rules"),
});

const moveDen = (occupancy: "carry" | null) =>
  changeset("cs.move-den", "Move the den to the hollow.", {
    operations: [
      {
        opId: "op-1",
        action: "move",
        entityId: { id: "den-1" },
        toSpaceId: { id: "hollow" },
        toLocationId: null,
        occupancy,
      },
    ],
    requiredGrants: grants("entities"),
  });
export const moveOccupiedDen = moveDen(null);
export const moveDenCarrying = moveDen("carry");

const successor = (answer: string | null) =>
  changeset("cs.successor", "The eldest kin inherits on death.", {
    questions: [
      {
        id: "q-existing",
        text: "Does the policy cover deaths already journaled?",
        options: [
          { id: "future-only", label: "Future deaths only" },
          { id: "rewrite", label: "Rewrite history" },
        ],
        answer: answer === null ? null : { optionId: answer, note: "History is never rewritten." },
      },
    ],
    operations: [
      {
        opId: "op-1",
        action: "update",
        target: "policy-reference",
        id: { id: "lifecycle.successor" },
        policyRef: "pack.successor-eldest@1",
      },
    ],
    requiredGrants: grants("policies"),
  });
export const successorUnanswered = successor(null);
export const successorAnswered = successor("future-only");

export const mutualRules = changeset("cs.mutual-rules", "A bell and a chime answer each other.", {
  operations: [
    {
      opId: "op-1",
      action: "create",
      target: "rule",
      id: "pack.bell",
      symbol: null,
      rule: rule(
        "pack.bell",
        { kind: "event", eventType: "chime.rang", eventVersion: 1 },
        "bell.ring",
      ),
    },
    {
      opId: "op-2",
      action: "create",
      target: "rule",
      id: "pack.chime",
      symbol: null,
      rule: rule(
        "pack.chime",
        { kind: "event", eventType: "bell.rang", eventVersion: 1 },
        "chime.ring",
      ),
    },
  ],
  requiredGrants: grants("rules"),
});

/** Everything the schema forbids, once each, on an otherwise valid changeset. */
export const hostile = {
  ...streetSafety,
  base: {
    timelineId: "timeline-live",
    heads: [{ partitionId: "partition-a", revision: 40n }],
  },
  extra: true,
  operations: [
    {
      ...streetSafety.operations[0],
      rule: "When a fox is on the street, shout at it.",
    },
    {
      opId: "op-2",
      action: "create",
      target: "component",
      id: "comp-1",
      symbol: null,
      entityId: { id: "fox-1" },
      componentType: "pack.water",
      componentVersion: 1,
      value: { level: 3, sql: "DROP TABLE world_events" },
    },
    {
      opId: "op-3",
      action: "remove",
      target: "entity",
      id: { id: "fox-9" },
      apiKey: "sk-redacted",
    },
  ],
};
