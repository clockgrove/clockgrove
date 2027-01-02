import { DEFAULT_CONSOLIDATION_POLICY_RESOURCE } from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";

// Committed packs are valid, so pack conformance never reaches a refusal. This file keeps one case per
// published refusal code (docs/refusal-codes.md) and the artifact identity properties no golden covers.
import {
  buildWorldPack,
  encodeResource,
  lintWorldPack,
  NAMED_RANDOM_ALGORITHM,
  validateWorldPack,
  type WorldPackPorts,
} from "../src/index.js";

const catalog = [
  { type: "world.move", version: 1 },
  { type: "world.say", version: 1 },
  { type: "resource.offer", version: 1 },
  { type: "object.create", version: 1 },
];

const ports: WorldPackPorts = {
  canonicalBytes: encodeResource,
  commandCatalog: catalog,
  visitorActs: ["move"],
  eventCatalog: ["weather.changed"],
  async sha256(bytes) {
    const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  },
};

type Json = Record<string, any>;

interface Context {
  docs: Record<string, unknown>;
  manifest: Json;
}

const frame = () => ({
  frameId: "frame-ground",
  version: 1,
  dimensions: 2,
  unit: { name: "meter", fractionalDigits: 3 },
  axes: {
    axes: [
      { name: "x", positiveDirection: "east" },
      { name: "y", positiveDirection: "north" },
    ],
  },
  origin: [0n, 0n],
  gravity: { kind: "constant-vector", vector: [0n, 0n] },
});

const space = (): Json => ({
  id: "unit.hall",
  version: 1,
  frame: frame(),
  regions: [
    {
      regionId: "den",
      version: 1,
      frameId: "frame-ground",
      frameVersion: 1,
      shape: { kind: "rectangle", min: [0n, 0n], max: [2000n, 1000n] },
    },
  ],
  anchorGraph: null,
});

const rule = (): Json => ({
  schemaVersion: 1,
  id: "unit.chime",
  version: 1,
  trigger: { kind: "event", eventType: "needs.changed", eventVersion: 1 },
  bindings: [],
  condition: null,
  intents: [
    {
      commandType: "world.move",
      commandVersion: 1,
      payload: { x: { op: "literal", type: "integer", value: 1n } },
    },
  ],
  budget: { maxFanout: 2, maxDepth: 3, cooldownMs: 5n },
});

const behavior = (): Json => ({
  type: "clockgrove.world-behavior-policy",
  policy: {
    schemaVersion: 1,
    version: "unit-1",
    decisionIntervalMs: 60000n,
    hungerPerInterval: 100,
    wetnessPerInterval: 100,
    dryingPerInterval: 100,
  },
});

const capability = (): Json => ({
  id: "unit.look",
  version: 1,
  kind: "inspect",
  commands: [{ type: "world.say", version: 1 }],
});

const seeds = (): Json[] => [
  {
    key: "unit.first",
    type: "world.move",
    version: 1,
    payload: { to: 1n, name: "a" },
  },
  {
    key: "unit.second",
    type: "world.say",
    version: 1,
    payload: { text: "hi", list: [1, 2] },
  },
];

async function build(edit: (context: Context) => void = () => undefined) {
  const docs: Record<string, unknown> = {
    "traits/needs.json": {
      id: "unit.needs",
      version: 1,
      traits: [],
      components: {
        "clockgrove.actor": {
          type: "clockgrove.actor",
          version: 1,
          state: {
            integratedAt: 0n,
            meters: [
              {
                name: "hunger",
                value: 3000,
                remainder: 0n,
                perInterval: 100,
                weight: 5000,
                relief: "food",
                reliefPerUnit: 1000,
                urgent: 7000,
                harm: 7000,
              },
              {
                name: "wetness",
                value: 0,
                remainder: 0n,
                perInterval: 100,
                rain: true,
                dryingPerInterval: 100,
                weight: 5000,
                relief: "shelter",
                harm: 6000,
              },
            ],
          },
        },
      },
    },
    "archetypes/resident.json": {
      id: "unit.resident",
      version: 1,
      traits: [{ id: "unit.needs", version: 1 }],
      components: {},
    },
    "spaces/hall.json": space(),
    "rules/chime.json": rule(),
    "actors/resident.json": {
      id: "unit.actor",
      archetype: { id: "unit.resident", version: 1 },
      traits: [],
      overrides: [],
      capabilities: [{ id: "unit.look", version: 1 }],
      placement: {
        space: { id: "unit.hall", version: 1 },
        coordinates: [10n, 20n],
      },
    },
    "policies/clock.json": {
      type: "clockgrove.clock-policy",
      epoch: 0n,
      wallEpoch: "2026-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 1,
      decisionIntervalMs: 60000n,
    },
    "policies/behavior.json": behavior(),
  };
  const randomStreams = [
    {
      name: "weather",
      algorithm: NAMED_RANDOM_ALGORITHM,
      algorithmVersion: 1,
      seed: "unit-seed",
      state: [-1, 5, -6, 0],
      draws: 0,
    },
  ];
  const manifest: Json = {
    schemaVersion: 2,
    id: "unit.pack",
    version: "1.0.0",
    engineCompatibility: ">=1.0.0 <2.0.0",
    dependencies: [],
    components: [{ type: "clockgrove.actor", version: 1 }],
    archetypes: [{ id: "unit.resident", version: 1, path: "archetypes/resident.json" }],
    traits: [{ id: "unit.needs", version: 1, path: "traits/needs.json" }],
    spaces: [{ id: "unit.hall", version: 1, path: "spaces/hall.json" }],
    actors: [{ id: "unit.actor", version: 1, path: "actors/resident.json" }],
    rules: [{ id: "unit.chime", version: 1, path: "rules/chime.json" }],
    capabilities: [capability()],
    policies: [
      { id: "unit.clock", version: 1, path: "policies/clock.json" },
      { id: "unit.behavior", version: 1, path: "policies/behavior.json" },
    ],
    cognitiveSeeds: [],
    randomStreams,
    assets: [{ id: "unit.badge" }],
    seedCommands: seeds(),
    migrations: [],
    expectedSeedProjectionHash: await ports.sha256(ports.canonicalBytes(randomStreams)),
  };
  edit({ docs, manifest });
  const resources: Record<string, Uint8Array> = {};
  for (const [path, value] of Object.entries(docs)) resources[path] = encodeResource(value);
  for (const field of ["archetypes", "traits", "spaces", "actors", "rules", "policies"] as const)
    for (const item of manifest[field] as Json[])
      item.sha256 = await ports.sha256(resources[item.path]!);
  return { manifest, resources, dependencyArtifacts: [] as [] };
}

const refusal = (code: string, path: string) => ({
  ok: false,
  error: { code, path, message: expect.any(String) },
});

async function built(edit?: (context: Context) => void) {
  const result = await buildWorldPack(await build(edit), ports);
  if (!result.ok) throw new Error(`${result.error.code} ${result.error.path}`);
  return result.value;
}

type Case = [code: string, path: string, edit: (context: Context) => void];
const doc = (context: Context, path: string): Json => context.docs[path] as Json;
const actor = (context: Context): Json => doc(context, "actors/resident.json");
const behaviorPolicy = (context: Context): Json => doc(context, "policies/behavior.json").policy;

function addConsolidationPolicy(
  { docs, manifest }: Context,
  fields: Json,
  path = "policies/consolidation.json",
) {
  docs[path] = { ...DEFAULT_CONSOLIDATION_POLICY_RESOURCE, ...fields };
  manifest.policies.push({ id: `unit.consolidation${manifest.policies.length}`, version: 1, path });
}

function addActorCommandPolicy(
  { docs, manifest }: Context,
  fields: Json,
  path = "policies/actor-commands.json",
) {
  docs[path] = {
    type: "clockgrove.actor-command-policy",
    schemaVersion: 1,
    callsPerTurn: 1,
    commands: ["world.say"],
    ...fields,
  };
  manifest.policies.push({
    id: `unit.actor-commands${manifest.policies.length}`,
    version: 1,
    path,
  });
}

function addCrisisReferralPolicy({ docs, manifest }: Context, fields: Json) {
  docs["policies/crisis-referral.json"] = {
    type: "clockgrove.crisis-referral-policy",
    version: "unit-1",
    text: "Placeholder referral text.",
    resource: "Placeholder resource",
    steering: "Placeholder steering.",
    ...fields,
  };
  manifest.policies.push({
    id: `unit.crisis-referral${manifest.policies.length}`,
    version: 1,
    path: "policies/crisis-referral.json",
  });
}

function addDisclosurePolicy(
  { docs, manifest }: Context,
  actors: Json[],
  path = "policies/disclosure.json",
): void {
  docs[path] = { type: "clockgrove.disclosure-policy", schemaVersion: 1, actors };
  manifest.policies.push({ id: `unit.disclosure${manifest.policies.length}`, version: 1, path });
}

function addBeliefPolicy({ docs, manifest }: Context, fields: Json, path = "policies/belief.json") {
  docs[path] = {
    type: "clockgrove.belief-policy",
    schemaVersion: 1,
    bindingLifetime: 86_400_000,
    learning: "on",
    optOutActors: [],
    initialConfidence: 7500,
    testimonyConfidence: 7500,
    reinforcement: 1000,
    weakening: 5000,
    contradictedBelow: 3000,
    episodeMemoryValue: 0,
    assumedFreshness: 10000,
    ...fields,
  };
  manifest.policies.push({
    id: `unit.belief${manifest.policies.length}`,
    version: 1,
    path,
  });
}

/** Whatever the actor sees taken, it supposes is with whoever took it, unless `conclude` says otherwise. */
const guessRule = (conclude: Json = {}) => ({
  id: "taker-has-it",
  actorIds: ["unit.actor"],
  when: [{ relation: "took", thingId: { any: "thing" }, doerId: { any: "taker" } }],
  conclude: {
    relation: "is-at",
    subjectId: { any: "thing" },
    placeId: { any: "taker" },
    ...conclude,
  },
  confidence: 6000,
});

function addDeedPolicy({ docs, manifest }: Context, fields: Json, path = "policies/deeds.json") {
  docs[path] = { type: "clockgrove.deed-policy", schemaVersion: 1, ...fields };
  manifest.policies.push({ id: `unit.deeds${manifest.policies.length}`, version: 1, path });
}

function addRelationshipPolicy(
  { docs, manifest }: Context,
  fields: Json,
  path = "policies/relationship.json",
) {
  const type = (cap: number, decay: number) => ({ cap, decay });
  docs[path] = {
    type: "clockgrove.relationship-policy",
    schemaVersion: 1,
    relationships: "on",
    optOutActors: [],
    decayIntervalMs: 604800000,
    types: {
      trust: type(10000, 100),
      affection: type(10000, 100),
      familiarity: type(10000, 250),
      fear: type(10000, 500),
    },
    evidence: {
      presence: { trust: 100, affection: 0, familiarity: 500, fear: 0 },
      harm: { trust: -2500, affection: 0, familiarity: 0, fear: 1500 },
    },
    ...fields,
  };
  manifest.policies.push({ id: `unit.relationship${manifest.policies.length}`, version: 1, path });
}

function addStructuralCatalog({ docs, manifest }: Context, kind: string, toId: string) {
  const path = "policies/structural.json";
  docs[path] = {
    type: "clockgrove.structural-relationships",
    schemaVersion: 1,
    kinds: ["unit.neighbor"],
    relationships: [{ id: "unit.link", kind, fromId: "unit.actor", toId }],
  };
  manifest.policies.push({ id: "unit.structural", version: 1, path });
}

function addVisitorPolicy({ docs, manifest }: Context, extra: Json) {
  const path = "policies/visitors.json";
  docs[path] = {
    type: "clockgrove.visitor-policy",
    schemaVersion: 1,
    entrySpaceId: "unit.hall",
    spaces: [{ id: "unit.hall", name: "Hall", description: "A bare hall.", exits: [] }],
    entities: [],
    ...extra,
  };
  manifest.policies.push({ id: "unit.visitors", version: 1, path });
}

const cases: Case[] = [
  [
    "INVALID_CLOCK_POLICY",
    "manifest.policies[0].time",
    (c) => (doc(c, "policies/clock.json").time = "sometimes"),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].actLengths.juggle",
    (c) => addVisitorPolicy(c, { actLengths: { move: 0, juggle: 1 } }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].actLengths.say",
    (c) => addVisitorPolicy(c, { actLengths: { say: 5000 } }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].rousing[1].event",
    (c) =>
      addVisitorPolicy(c, {
        rousing: [
          { event: "weather.changed", text: "Rain." },
          { event: "weather.imagined", text: "Snow." },
        ],
      }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].relationships",
    (c) => addStructuralCatalog(c, "unit.unknown", "unit.actor"),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].relationships[0].toId",
    (c) => addStructuralCatalog(c, "unit.neighbor", "unit.unplaced"),
  ],
  [
    "SURFACE_BUDGET_EXCEEDED",
    "manifest.policies[1]#policy.surfaces.zones",
    (c) => {
      const zone = (id: string) => ({
        id,
        host: { kind: "object", objectId: "unit.resident" },
        channels: [{ channel: "wear", initial: 0 }],
        markCapacity: 0,
      });
      behaviorPolicy(c).surfaces = {
        schemaVersion: 1,
        budgets: { zones: 1, marksPerZone: 0 },
        channels: [
          {
            id: "wear",
            max: 10,
            carried: false,
            bands: [{ name: "worn", min: 1, max: 10 }],
            recovery: { driver: "none" },
          },
        ],
        zones: [zone("unit.a"), zone("unit.b")],
        interactions: [],
      };
    },
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[1]#policy.ecology.sources",
    (c) => {
      behaviorPolicy(c).ecology = {
        schemaVersion: 1,
        sources: [],
        perishables: [],
        plants: [],
      };
    },
  ],
  // The sound of an act never says which it was.
  [
    "INVALID_RULE",
    "manifest.rules[0]#rule.trigger.act",
    (c) =>
      (doc(c, "rules/chime.json").trigger = {
        kind: "perception",
        characterId: "hall.keeper",
        sense: "sound",
        eventType: "visitor.use",
        aboutId: null,
        act: "took",
      }),
  ],
  [
    "INVALID_RULE",
    "manifest.rules[0]#rule.intents[0].commandType",
    (c) => {
      doc(c, "rules/chime.json").intents[0].commandType = "resource.offer";
    },
  ],
  [
    "INVALID_SEED_COMMAND",
    "manifest.seedCommands[0].payload",
    ({ manifest }) => {
      manifest.seedCommands[0] = {
        key: "unit.unbacked",
        type: "resource.offer",
        version: 1,
        payload: { objectId: "unit.a", kind: "water", quantity: 1 },
      };
    },
  ],

  [
    "UNSUPPORTED_SCHEMA_VERSION",
    "manifest.schemaVersion",
    ({ manifest }) => (manifest.schemaVersion = 99),
  ],
  [
    "UNSUPPORTED_SCHEMA_VERSION",
    "manifest.schemaVersion",
    ({ manifest }) => (manifest.schemaVersion = 1),
  ],
  [
    "MALFORMED_RESOURCE",
    "manifest.actors[0]#initialGoals",
    (c) => {
      actor(c).initialGoals = " ";
    },
  ],
  [
    "MALFORMED_RESOURCE",
    "manifest.actors[0]#initialGoals",
    (c) => {
      actor(c).initialGoals = "é".repeat(4097);
    },
  ],
  [
    "MALFORMED_RESOURCE",
    "manifest.actors[0]#initialGoals",
    (c) => {
      delete actor(c).placement;
      actor(c).initialGoals = "Remember.";
    },
  ],
  ["MALFORMED_RESOURCE", "manifest.actors[0].archetype", (c) => (actor(c).archetype = null)],
  [
    "MALFORMED_RESOURCE",
    "manifest.actors[0]#lifecycle.parentIds",
    (c) =>
      (actor(c).lifecycle = {
        householdId: "den",
        parentIds: ["unit.b", "unit.a"],
        generation: 2,
        bornAt: 5n,
      }),
  ],
  [
    "RESOURCE_IDENTITY_MISMATCH",
    "manifest.spaces[0]",
    (c) => (doc(c, "spaces/hall.json").id = "unit.other"),
  ],
  [
    "INVALID_SPACE",
    "manifest.spaces[0]#frame.unit.name",
    (c) => (doc(c, "spaces/hall.json").frame.unit.name = "cm"),
  ],
  [
    "UNKNOWN_FIELD",
    "manifest.spaces[0].colour",
    (c) => (doc(c, "spaces/hall.json").colour = "red"),
  ],
  [
    "UNKNOWN_PARENT",
    "manifest.spaces[0].parent",
    (c) => (doc(c, "spaces/hall.json").parent = { id: "unit.town", version: 1 }),
  ],
  [
    "UNKNOWN_PARENT",
    "manifest.spaces[0]#regions[0].parent.regionId",
    (c) =>
      (doc(c, "spaces/hall.json").regions[0].parent = {
        regionId: "porch",
        version: 1,
      }),
  ],
  [
    "PARENT_CYCLE",
    "manifest.spaces[0]#regions[0].parent",
    (c) =>
      (doc(c, "spaces/hall.json").regions[0].parent = {
        regionId: "den",
        version: 1,
      }),
  ],
  [
    "INVALID_RULE",
    "manifest.rules[0]#rule.trigger.characterId",
    (c) =>
      (doc(c, "rules/chime.json").trigger = {
        kind: "perception",
        characterId: "hall.nobody",
        sense: "sound",
        eventType: "visitor.use",
        aboutId: null,
      }),
  ],
  [
    "INVALID_RULE",
    "manifest.rules[0]#rule.intents[0].commandType",
    (c) => (doc(c, "rules/chime.json").intents[0].commandVersion = 7),
  ],
  [
    "INVALID_CAPABILITY",
    "manifest.capabilities[0].kind",
    ({ manifest }) => (manifest.capabilities[0].kind = "teleport"),
  ],
  [
    "UNKNOWN_COMMAND",
    "manifest.capabilities[0].commands[0]",
    ({ manifest }) => (manifest.capabilities[0].commands = [{ type: "world.fly", version: 1 }]),
  ],
  [
    "DUPLICATE_IDENTITY",
    "manifest.capabilities[1]",
    ({ manifest }) => manifest.capabilities.push(capability()),
  ],
  [
    "UNKNOWN_CAPABILITY",
    "manifest.actors[0].capabilities[0]",
    (c) => (actor(c).capabilities = [{ id: "unit.ghost", version: 1 }]),
  ],
  [
    "INVALID_SEED_COMMAND",
    "manifest.seedCommands[0].payload",
    ({ manifest }) => (manifest.seedCommands[0].payload = { run: () => 1 }),
  ],
  [
    "LIMIT_EXCEEDED",
    "manifest.seedCommands",
    ({ manifest }) =>
      (manifest.seedCommands = Array.from({ length: 1025 }, (_, i) => ({
        key: `unit.k${i}`,
        type: "world.move",
        version: 1,
        payload: {},
      }))),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[1]#policy.hungerWieght",
    (c) => (behaviorPolicy(c).hungerWieght = 5000),
  ],
  [
    "DUPLICATE_POLICY",
    "manifest.policies[2]",
    ({ docs, manifest }) => {
      docs["policies/behavior2.json"] = behavior();
      manifest.policies.push({
        id: "unit.behavior2",
        version: 1,
        path: "policies/behavior2.json",
      });
    },
  ],
  [
    "UNSUPPORTED_POLICY",
    "manifest.policies[1]",
    ({ docs }) => (docs["policies/behavior.json"] = { type: "other.policy" }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].actorId",
    (c) => addActorCommandPolicy(c, { actorId: "unit.absent" }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].commands[0]",
    (c) => addActorCommandPolicy(c, { commands: ["resource.offer"] }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].callsPerTurn",
    (c) => addActorCommandPolicy(c, { callsPerTurn: 2 }),
  ],
  [
    "DUPLICATE_POLICY",
    "manifest.policies[3]",
    (c) => {
      addActorCommandPolicy(c, {});
      addActorCommandPolicy(c, {}, "policies/actor-commands2.json");
    },
  ],
  // The stored referral item's bounds (db/schema/10_conversations.sql) hold at admission.
  [
    "INVALID_POLICY",
    "manifest.policies[2].version",
    (c) => addCrisisReferralPolicy(c, { version: "v".repeat(257) }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2]",
    (c) => addCrisisReferralPolicy(c, { text: "t".repeat(8100) }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].actors[0].withhold[0]",
    (c) => addDisclosurePolicy(c, [{ actorId: "unit.actor", withhold: [{ id: "all" }] }]),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].actors[0].withhold[0].about[0]",
    (c) =>
      addDisclosurePolicy(c, [
        { actorId: "unit.actor", withhold: [{ id: "private", about: ["unit.absent"] }] },
      ]),
  ],
  [
    "DUPLICATE_POLICY",
    "manifest.policies[3]",
    (c) => {
      addDisclosurePolicy(c, []);
      addDisclosurePolicy(c, [], "policies/disclosure2.json");
    },
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].optOutActors[0]",
    (c) => addBeliefPolicy(c, { optOutActors: ["unit.nobody"] }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].optOutActors[1]",
    (c) => addBeliefPolicy(c, { optOutActors: ["unit.actor", "unit.actor"] }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].weakening",
    (c) => addBeliefPolicy(c, { weakening: 10001 }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].testimonyConfidence",
    (c) => addBeliefPolicy(c, { testimonyConfidence: 10001 }),
  ],
  [
    "DUPLICATE_POLICY",
    "manifest.policies[3]",
    (c) => {
      addBeliefPolicy(c, {});
      addBeliefPolicy(c, {}, "policies/belief2.json");
    },
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].guesses[0].conclude.placeId",
    (c) => addBeliefPolicy(c, { guesses: [guessRule({ placeId: "unit.nowhere" })] }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].guesses[0].conclude.placeId.any",
    (c) => addBeliefPolicy(c, { guesses: [guessRule({ placeId: { any: "elsewhere" } })] }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].optOutActors[0]",
    (c) => addRelationshipPolicy(c, { optOutActors: ["unit.nobody"] }),
  ],
  [
    "UNKNOWN_FIELD",
    "manifest.policies[2].types.respect",
    (c) => {
      addRelationshipPolicy(c, {});
      (c.docs["policies/relationship.json"] as Json).types.respect = { cap: 1, decay: 1 };
    },
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].evidence.harm.fear",
    (c) => {
      addRelationshipPolicy(c, {});
      (c.docs["policies/relationship.json"] as Json).evidence.harm.fear = 10001;
    },
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].decayIntervalMs",
    (c) => addRelationshipPolicy(c, { decayIntervalMs: 0 }),
  ],
  [
    "DUPLICATE_POLICY",
    "manifest.policies[3]",
    (c) => {
      addRelationshipPolicy(c, {});
      addRelationshipPolicy(c, {}, "policies/relationship2.json");
    },
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[1]#policy.ownership.belongings[0].owner.objectId",
    (c) =>
      (behaviorPolicy(c).ownership = {
        schemaVersion: 1,
        belongings: [
          { objectId: "unit.actor", owner: { kind: "character", objectId: "unit.nobody" } },
        ],
      }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].confidence.seen",
    (c) => addDeedPolicy(c, { confidence: { seen: -1, heard: 0 } }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].regard.took.fadesOverMs",
    (c) => addDeedPolicy(c, { regard: { took: { trust: -1, fadesOverMs: 0 } } }),
  ],
  [
    "DUPLICATE_POLICY",
    "manifest.policies[3]",
    (c) => {
      addDeedPolicy(c, {});
      addDeedPolicy(c, {}, "policies/deeds2.json");
    },
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].cadenceMs",
    (c) => addConsolidationPolicy(c, { cadenceMs: 0 }),
  ],
  [
    "INVALID_POLICY",
    "manifest.policies[2].optOutActors[0]",
    (c) => addConsolidationPolicy(c, { optOutActors: ["unit.nobody"] }),
  ],
  [
    "DUPLICATE_POLICY",
    "manifest.policies[3]",
    (c) => {
      addConsolidationPolicy(c, {});
      addConsolidationPolicy(c, {}, "policies/consolidation2.json");
    },
  ],
  [
    "UNKNOWN_SPACE",
    "manifest.actors[0].placement.space",
    (c) => (actor(c).placement.space = { id: "unit.nowhere", version: 1 }),
  ],
  [
    "INVALID_PLACEMENT",
    "manifest.actors[0].placement.coordinates",
    (c) => (actor(c).placement.coordinates = [2001n, 20n]),
  ],
  ...["version", "path", "sha256", "mediaType", "license", "anchors"].map(
    (field): Case => [
      "UNKNOWN_FIELD",
      `manifest.assets[0].${field}`,
      ({ manifest }) => (manifest.assets[0][field] = field === "version" ? 1 : "x"),
    ],
  ),
  ["INVALID_IDENTITY", "manifest.assets[0].id", ({ manifest }) => (manifest.assets[0].id = "x")],
  [
    "DUPLICATE_IDENTITY",
    "manifest.assets[1]",
    ({ manifest }) => manifest.assets.push({ id: "unit.badge" }),
  ],
];

describe("world pack refusals", () => {
  it.each(cases)("refuses %s at %s", async (code, path, edit) => {
    expect(await buildWorldPack(await build(edit), ports)).toEqual(refusal(code, path));
  });

  it("states the declared and actual hash of a tampered resource", async () => {
    const source = await build();
    const bytes = source.resources["traits/needs.json"]!.slice();
    bytes[1] = 0x58;
    source.resources["traits/needs.json"] = bytes;
    const declared = (source.manifest.traits as Json[])[0]!.sha256;
    expect(await buildWorldPack(source, ports)).toEqual({
      ok: false,
      error: {
        code: "HASH_MISMATCH",
        path: "manifest.traits[0].sha256",
        message: `traits/needs.json: declared hash differs from the supplied bytes: expected ${declared}, actual ${await ports.sha256(bytes)}`,
      },
    });
  });

  it("never throws for hostile sources and fails closed without a command catalog", async () => {
    for (const hostile of [null, undefined, 1, "x", [], {}, { manifest: null }])
      expect((await buildWorldPack(hostile, ports)).ok).toBe(false);
    const { commandCatalog: _omitted, ...bare } = ports;
    expect(await buildWorldPack(await build(), bare)).toEqual(
      refusal("UNKNOWN_COMMAND", "manifest.capabilities[0].commands[0]"),
    );
  });

  it("accepts a crisis referral policy whose item fills the stored 8 KiB", async () => {
    // 8,192 bytes as PostgreSQL renders it: the other fields and separators take 97.
    await built((c) => addCrisisReferralPolicy(c, { text: "t".repeat(8192 - 97) }));
  });

  it("accepts an actor command policy in a valid pack", async () => {
    await built((c) => addActorCommandPolicy(c, {}));
    await built((c) => addActorCommandPolicy(c, { actorId: "unit.actor" }));
  });

  it("accepts a declared actor's memory disclosure policy", async () => {
    await built((c) =>
      addDisclosurePolicy(c, [
        {
          actorId: "unit.actor",
          withhold: [{ id: "private", kinds: ["belief"], about: ["unit.actor"] }],
        },
      ]),
    );
  });

  it("accepts a belief policy that opts out a declared actor and gives it a rule to guess by", async () => {
    await built((c) =>
      addBeliefPolicy(c, {
        learning: "off",
        optOutActors: ["unit.actor"],
        testimonyConfidence: 6000,
        guesses: [guessRule()],
      }),
    );
  });

  it("accepts a relationship policy that opts out a declared actor", async () => {
    await built((c) => addRelationshipPolicy(c, { optOutActors: ["unit.actor"] }));
  });

  it("accepts a consolidation policy that opts out a declared actor", async () => {
    await built((context) => addConsolidationPolicy(context, { optOutActors: ["unit.actor"] }));
  });

  it("accepts graph extraction routes through either gateway and refuses another provider", async () => {
    const withProvider = (provider: string) => (c: Context) => {
      c.docs["policies/graph-extraction.json"] = {
        type: "clockgrove.graph-extraction-policy",
        extractor: "unit",
        extractorVersion: "1",
        claimConfidenceFloor: 8000,
        identityConfidenceFloor: 9000,
        budgetMicrousd: 100000,
        alias: {
          alias: "graph.extract",
          policyVersion: "unit@1",
          maxInputTokens: 45000,
          maxOutputTokens: 4096,
          timeouts: { firstByteMs: 1000, idleMs: 1000, totalMs: 5000 },
          routes: [
            {
              id: "unit-graph",
              provider,
              model: "openai/gpt-5-mini",
              credential: "OPENROUTER_API_KEY",
              priceUsdPerMTok: { input: 0, output: 0 },
            },
          ],
        },
      };
      c.manifest.policies.push({
        id: "unit.graph-extraction",
        version: 1,
        path: "policies/graph-extraction.json",
      });
    };
    await built(withProvider("openrouter"));
    await built(withProvider("vercel-ai-gateway"));
    expect(await buildWorldPack(await build(withProvider("openai")), ports)).toEqual(
      refusal("INVALID_POLICY", "manifest.policies[2].alias.routes[0].provider"),
    );
  });

  it("accepts a placement on a region boundary", async () => {
    await built((c) => (actor(c).placement.coordinates = [2000n, 1000n]));
  });
});

describe("pack size", () => {
  async function richPack(actors: number, assets: number) {
    const source = await build(({ docs, manifest }) => {
      for (let n = 0; n < actors; n++) {
        const path = `actors/a${n}.json`;
        docs[path] = {
          ...(docs["actors/resident.json"] as Json),
          id: `unit.actor${n}`,
        };
        manifest.actors.push({ id: `unit.actor${n}`, version: 1, path });
      }
      for (let n = 0; n < assets; n++) manifest.assets.push({ id: `unit.a${n}` });
    });
    return source;
  }

  it("loads about 80 actors with 100 assets and refuses a limit below its default", async () => {
    expect((await buildWorldPack(await richPack(80, 100), ports)).ok).toBe(true);
    expect(
      await buildWorldPack(await build(), {
        ...ports,
        limits: { resources: 256 },
      }),
    ).toEqual(refusal("MALFORMED_SOURCE", "ports.limits.resources"));
  });

  it("admits a pack beyond the default only when the owner raises the limit", async () => {
    const source = await richPack(1100, 0);
    expect(await buildWorldPack(source, ports)).toEqual(
      refusal("LIMIT_EXCEEDED", "source.resources"),
    );
    expect((await buildWorldPack(source, { ...ports, limits: { resources: 2048 } })).ok).toBe(true);
  });
});

describe("artifact identity", () => {
  it("binds every collection into the content hash and keeps seed command order", async () => {
    const base = (await built()).artifact.contentHash;
    const edits: ((context: Context) => void)[] = [
      (c) => (doc(c, "spaces/hall.json").regions[0].shape.max = [3000n, 1000n]),
      (c) => (doc(c, "rules/chime.json").budget.maxFanout = 3),
      ({ manifest }) => (manifest.capabilities[0].kind = "influence"),
      ({ manifest }) => manifest.seedCommands.reverse(),
      ({ manifest }) => (manifest.assets[0].id = "unit.banner"),
    ];
    for (const edit of edits) expect((await built(edit)).artifact.contentHash).not.toBe(base);
  });
});

describe("pack lint", () => {
  it("flags an event trigger on a world event version that is not the type's one version", async () => {
    const lint = async (eventVersion: number) => {
      const source = await build(
        (c) =>
          (doc(c, "rules/chime.json").trigger = {
            kind: "event",
            eventType: "routine.selected",
            eventVersion,
          }),
      );
      const result = await validateWorldPack(source, ports);
      if (!result.ok) throw new Error(`${result.error.code} ${result.error.path}`);
      return lintWorldPack(result.value);
    };
    expect(await lint(2)).toEqual([]);
    expect(await lint(1)).toEqual([
      {
        code: "UNKNOWN_EVENT_VERSION",
        path: "rules/chime.json#rule.trigger.eventVersion",
        message: expect.any(String),
      },
    ]);
  });
});
