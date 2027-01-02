import { encodeResource, NAMED_RANDOM_ALGORITHM, type PackMedia } from "@clockgrove/world-pack-sdk";

export type Json = Record<string, any>;

export interface FixtureSource {
  manifest: Json;
  resources: Record<string, Uint8Array>;
  media?: Record<string, PackMedia>;
  dependencyArtifacts: [];
}

/**
 * Committed seed projection hashes of the lamp-hall fixture, one per version. The world identity
 * is a function of the pack id and version, so each version projects to a different hash.
 */
export const EXPECTED_SEED_PROJECTION_HASHES: Record<string, string> = {
  "1.0.0": "a0d19f9959d71e73d8f1fb9fc72e555197877974bb69b0e3ce15afc62b1c2238",
  "1.1.0": "cf6ae0bccf180915ba4f7ff15cbba8467a4bcad50c09e8795e9d6e9bb956ef1b",
};

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const frame = (frameId: string) => ({
  frameId,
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

const space = (id: string, frameId: string, regionId: string): Json => ({
  id,
  version: 1,
  frame: frame(frameId),
  regions: [
    {
      regionId,
      version: 1,
      frameId,
      frameVersion: 1,
      shape: { kind: "rectangle", min: [0n, 0n], max: [2000n, 1000n] },
    },
  ],
  anchorGraph: null,
});

const weather = (rainIntensity: number): Json => ({ schemaVersion: 2, rainIntensity });

const actor = (id: string, placement: Json | null): Json => ({
  id,
  archetype: { id: "lamp.keeper", version: 1 },
  traits: [],
  overrides: [],
  capabilities: [{ id: "lamp.look", version: 1 }],
  ...(placement === null ? {} : { placement }),
});

export interface FixtureContext {
  docs: Record<string, unknown>;
  manifest: Json;
}

export interface FixtureOptions {
  version?: string;
  expectedSeedProjectionHash?: string;
  edit?: (context: FixtureContext) => void;
}

/** A small neutral schema-2 pack: two spaces, three actors (two placed) and two seed commands. */
export async function buildLampHallSource(options: FixtureOptions = {}): Promise<FixtureSource> {
  const version = options.version ?? "1.0.0";
  const docs: Record<string, unknown> = {
    "traits/needs.json": {
      id: "lamp.needs",
      version: 1,
      traits: [],
      components: {
        "clockgrove.actor": {
          type: "clockgrove.actor",
          version: 1,
          state: {
            integratedAt:0n,meters:[{name:"hunger",value:3000,remainder:0n,perInterval:100,weight:5000,relief:"food",reliefPerUnit:1000,urgent:7000,harm:7000},{name:"wetness",value:0,remainder:0n,perInterval:100,rain:true,dryingPerInterval:100,weight:5000,relief:"shelter",harm:6000},],
          },
        },
      },
    },
    "archetypes/keeper.json": {
      id: "lamp.keeper",
      version: 1,
      traits: [{ id: "lamp.needs", version: 1 }],
      components: {},
    },
    "spaces/hall.json": space("lamp.hall", "frame-ground", "den"),
    "spaces/roof.json": space("lamp.roof", "frame-roof", "ridge"),
    "actors/keeper-one.json": actor("lamp.keeper-one", {
      space: { id: "lamp.hall", version: 1 },
      coordinates: [10n, 20n],
    }),
    "actors/keeper-two.json": actor("lamp.keeper-two", {
      space: { id: "lamp.roof", version: 1 },
      coordinates: [300n, 400n],
    }),
    "actors/statue.json": actor("lamp.statue", null),
    "policies/clock.json": {
      type: "clockgrove.clock-policy",
      epoch: 0n,
      wallEpoch: "2026-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 1,
      decisionIntervalMs: 60000n,
    },
    "policies/behavior.json": {
      type: "clockgrove.world-behavior-policy",
      policy: {
        schemaVersion: 1,
        version: "lamp-1",
        decisionIntervalMs: 60000n,
        hungerPerInterval: 100,
        wetnessPerInterval: 100,
        dryingPerInterval: 100,
      },
    },
  };
  const manifest: Json = {
    schemaVersion: 2,
    id: "fixture.lamp-hall",
    version,
    engineCompatibility: ">=1.0.0 <2.0.0",
    dependencies: [],
    components: [{ type: "clockgrove.actor", version: 1 }],
    archetypes: [{ id: "lamp.keeper", version: 1, path: "archetypes/keeper.json" }],
    traits: [{ id: "lamp.needs", version: 1, path: "traits/needs.json" }],
    spaces: [
      { id: "lamp.hall", version: 1, path: "spaces/hall.json" },
      { id: "lamp.roof", version: 1, path: "spaces/roof.json" },
    ],
    actors: [
      { id: "lamp.keeper-one", version: 1, path: "actors/keeper-one.json" },
      { id: "lamp.keeper-two", version: 1, path: "actors/keeper-two.json" },
      { id: "lamp.statue", version: 1, path: "actors/statue.json" },
    ],
    rules: [],
    capabilities: [
      {
        id: "lamp.look",
        version: 1,
        kind: "inspect",
        commands: [{ type: "world.weather.set", version: 2 }],
      },
    ],
    policies: [
      { id: "lamp.clock", version: 1, path: "policies/clock.json" },
      { id: "lamp.behavior", version: 1, path: "policies/behavior.json" },
    ],
    cognitiveSeeds: [],
    randomStreams: [
      {
        name: "weather",
        algorithm: NAMED_RANDOM_ALGORITHM,
        algorithmVersion: 1,
        seed: "lamp-hall-seed",
        state: [-1, 5, -6, 7],
        draws: 0,
      },
    ],
    assets: [{ id: "lamp.badge" }],
    seedCommands: [
      { key: "lamp.drizzle", type: "world.weather.set", version: 2, payload: weather(2500) },
      { key: "lamp.downpour", type: "world.weather.set", version: 2, payload: weather(7500) },
    ],
    migrations: [],
    expectedSeedProjectionHash:
      options.expectedSeedProjectionHash ??
      EXPECTED_SEED_PROJECTION_HASHES[version] ??
      "0".repeat(64),
  };
  options.edit?.({ docs, manifest });

  const resources: Record<string, Uint8Array> = {};
  for (const [path, value] of Object.entries(docs)) resources[path] = encodeResource(value);
  for (const field of ["archetypes", "traits", "spaces", "actors", "rules", "policies"])
    for (const item of manifest[field] as Json[]) item.sha256 = await sha256Hex(resources[item.path]!);
  return { manifest, resources, dependencyArtifacts: [] };
}

/** Lists whose order the format fixes: commands run in turn, the others must be sorted. */
const ORDERED = ["seedCommands", "facts", "materialClasses", "elementClasses"];

/** Same facts, different incidental order: every manifest list not in ORDERED, and the inventory. */
export function reorderSource(source: FixtureSource): FixtureSource {
  const manifest: Json = {};
  for (const key of Object.keys(source.manifest).reverse()) {
    const value = source.manifest[key];
    manifest[key] =
      Array.isArray(value) && !ORDERED.includes(key) ? structuredClone(value).reverse() : value;
  }
  const resources: Record<string, Uint8Array> = {};
  for (const key of Object.keys(source.resources).reverse())
    resources[key] = source.resources[key]!.slice();
  const media = source.media && Object.fromEntries(Object.entries(source.media).reverse());
  return { manifest, resources, ...(media && { media }), dependencyArtifacts: [] };
}
