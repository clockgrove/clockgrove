import type { NamedRandomState } from "@clockgrove/domain";
import {
  canonicalSerialize,
  drawNamedRandomStream,
  initializeNamedRandomStreams,
} from "@clockgrove/kernel";
import {
  BEHAVIOR_POLICY_TYPE,
  buildWorldPack,
  CLOCK_POLICY_TYPE,
  checkFacts,
  decodeResource,
  encodeResource,
  type GeneratedFacts,
  parseVisitorPolicy,
  parseWorldGenerator,
  type RoomPart,
  VISITOR_POLICY_TYPE,
  validateWorldPack,
  WORLD_GENERATOR_TYPE,
  type WorldGenerator,
} from "@clockgrove/world-pack-sdk";
import { previewSeedProjection, type SeedGenesisValue, seedGenesis } from "../src/genesis.js";
import type { Outcome, Refusal } from "./envelope.js";
import type { SdkSource } from "./pack-source.js";
import { packPorts, ports } from "./ports.js";

export type CheckMadeGame = (source: MadeSource, seed: SeedGenesisValue) => Promise<Outcome>;

export const MADE_WORLD_KIND = "clockgrove.made-world";
/** The version of the making rules below; a change to how a seed becomes a world raises it. */
export const MAKER_VERSION = 2;
// Changing how we play a layout must not redraw its rooms or exits.
const LAYOUT_VERSION = 1;
const STREAM = "parts";

type Json = Record<string, unknown>;

/** Why one made place or thing is in the world: its part, the rule that placed it, and the draw. */
export interface Placement {
  readonly subject: string;
  readonly part: string;
  readonly why: string;
  /** The zero-based index of the draw that chose the part. */
  readonly draw: number;
}

export interface SkippedSeed {
  readonly seed: number;
  readonly refusal: Refusal;
}

export interface MadeWorldRecord {
  readonly kind: typeof MADE_WORLD_KIND;
  readonly version: 1;
  readonly seed: number;
  readonly generator: { readonly id: string; readonly version: string };
  readonly maker: number;
  readonly pack: { readonly id: string; readonly version: string; readonly contentHash: string };
  readonly asked: number;
  readonly skipped: readonly SkippedSeed[];
  readonly placed: readonly Placement[];
  readonly walkthrough: readonly unknown[];
  readonly world: { readonly contentHash: string; readonly bundleHash: string };
}

export interface MadeSource {
  readonly manifest: Json;
  readonly resources: Record<string, Uint8Array>;
  readonly dependencyArtifacts: readonly [];
}

export type MakeResult =
  | { readonly ok: true; readonly source: MadeSource; readonly record: MadeWorldRecord }
  | { readonly ok: false; readonly refusal: Refusal; readonly skipped: readonly SkippedSeed[] };

interface Base {
  readonly source: SdkSource;
  readonly generator: WorldGenerator;
  readonly entry: Json;
  readonly interval: bigint;
  readonly pack: MadeWorldRecord["pack"];
}

const refusal = (code: string, path: string, message: string): Refusal => ({
  code,
  path,
  message,
});

class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.message);
  }
}

/** The base pack, its one generator, and the build identity the record cites. */
async function readBase(source: SdkSource): Promise<Base | Refusal> {
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) return validated.error;
  const manifest = source.manifest as Json;
  if (Object.hasOwn(manifest, "facts"))
    return refusal("INVALID_GENERATOR_PACK", "manifest.facts", "a generator makes the facts");
  let found: { generator: WorldGenerator; entry: Json } | undefined;
  for (const entry of manifest.policies as Json[]) {
    const path = entry.path as string;
    const policy = decodeResource(source.resources[path]!, path) as Json;
    if (policy.type === VISITOR_POLICY_TYPE)
      return refusal(
        "INVALID_GENERATOR_PACK",
        `resources/${path}`,
        "a generator makes the visitor policy",
      );
    if (policy.type === WORLD_GENERATOR_TYPE)
      found = { generator: parseWorldGenerator(policy, `resources/${path}`), entry };
  }
  if (!found)
    return refusal("MISSING_GENERATOR", "manifest.policies", "the pack declares no generator");
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) return built.error;
  const { packId, version, contentHash } = built.value.artifact;
  return {
    source,
    ...found,
    interval: validated.value.clockPolicy.decisionIntervalMs,
    pack: { id: packId, version, contentHash },
  };
}

/** Draws from the one stream a seed starts; every choice a seed makes comes from here. */
function chooser(generator: WorldGenerator, seed: number) {
  let state: NamedRandomState = initializeNamedRandomStreams(
    {
      version: 1,
      seed: canonicalSerialize([LAYOUT_VERSION, generator.id, generator.version, seed]),
    },
    [STREAM],
  );
  return (choices: number) => {
    const next = drawNamedRandomStream(state, STREAM);
    state = next.randomState;
    return {
      index: Number(BigInt.asUintN(32, next.draw.rawValue) % BigInt(choices)),
      draw: Number(next.draw.drawIndex),
    };
  };
}

const room = (id: string) => {
  const zero = [0n, 0n];
  return {
    id,
    version: 1,
    frame: {
      frameId: id,
      version: 1,
      dimensions: 2,
      unit: { name: "meter", fractionalDigits: 3 },
      axes: {
        axes: [
          { name: "x", positiveDirection: "east" },
          { name: "y", positiveDirection: "north" },
        ],
      },
      origin: zero,
      gravity: { kind: "constant-vector", vector: zero },
    },
    regions: [
      {
        frameId: id,
        frameVersion: 1,
        regionId: id,
        shape: { kind: "rectangle", min: zero, max: [2000n, 1000n] },
        version: 1,
      },
    ],
    anchorGraph: null,
  };
};

const factEntries = (subject: string, facts: GeneratedFacts) =>
  Object.entries(facts).map(([fact, value]) => ({ subject, fact, status: "confirmed", value }));

const byText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** The world one seed makes, before any check; refuses only when the joining rules cannot place it. */
async function compose(base: Base, seed: number) {
  const { generator } = base;
  const choose = chooser(generator, seed);
  const placed: Placement[] = [];
  const places =
    generator.places.min + choose(generator.places.max - generator.places.min + 1).index;
  const spaces: { id: string; part: RoomPart; exits: { name: string; to: string }[] }[] = [];
  for (let k = 0; k < places; k += 1) {
    const position = k === 0 ? "first" : k === places - 1 ? "last" : "middle";
    const rooms = generator.rooms.filter((part) => part.at === undefined || part.at === position);
    const picked = choose(rooms.length);
    const id = `${generator.id}.place-${k + 1}`;
    const part = rooms[picked.index]!;
    let why = "the entry, the first place made";
    if (k > 0) {
      const parents = generator.attach === "previous" ? [spaces[k - 1]!] : spaces;
      const options = parents.flatMap((parent) =>
        generator.joins
          .filter((join) => parent.exits.every((exit) => exit.name !== join.exit))
          .map((join) => ({ parent, join })),
      );
      if (options.length === 0)
        throw new Refused(
          refusal("NO_JOIN", "generator.joins", `no join is free for place ${k + 1}`),
        );
      const { parent, join } = options[choose(options.length).index]!;
      parent.exits.push({ name: join.exit, to: id });
      spaces.push({ id, part, exits: [{ name: join.back, to: parent.id }] });
      why = `${position === "last" ? "the goal, " : ""}joined ${join.exit} from ${parent.id}`;
    } else spaces.push({ id, part, exits: [] });
    placed.push({ subject: id, part: part.id, why, draw: picked.draw });
  }
  const things: { id: string; place: string; part: WorldGenerator["items"][number] }[] = [];
  for (const space of spaces) {
    const count =
      generator.things.min + choose(generator.things.max - generator.things.min + 1).index;
    for (let j = 0; j < count; j += 1) {
      const picked = choose(generator.items.length);
      const id = `${generator.id}.thing-${things.length + 1}`;
      const part = generator.items[picked.index]!;
      things.push({ id, place: space.id, part });
      placed.push({
        subject: id,
        part: part.id,
        why: `thing ${j + 1} in ${space.id}`,
        draw: picked.draw,
      });
    }
  }

  const manifest = structuredClone(base.source.manifest) as Json;
  const resources: Record<string, Uint8Array> = { ...base.source.resources };
  delete resources[base.entry.path as string];
  const policies = (manifest.policies as Json[]).filter((entry) => entry.path !== base.entry.path);
  const add = async (list: Json[], id: string, path: string, value: unknown) => {
    const bytes = encodeResource(value);
    resources[path] = bytes;
    list.push({ id, version: 1, path, sha256: await ports.sha256(bytes) });
  };
  let hasBehavior = false;
  for (const entry of policies) {
    const path = entry.path as string;
    const value = decodeResource(resources[path]!, path) as Json;
    if (value.type === BEHAVIOR_POLICY_TYPE) hasBehavior = true;
    if (value.type === CLOCK_POLICY_TYPE) {
      resources[path] = encodeResource({ ...value, time: "play" });
      entry.sha256 = await ports.sha256(resources[path]);
    }
  }
  if (!hasBehavior) {
    // Use Orchard's baseline needs at the generator's decision interval.
    await add(policies, `${generator.id}.behavior`, `policies/${generator.id}.behavior.json`, {
      type: BEHAVIOR_POLICY_TYPE,
      policy: {
        schemaVersion: 1,
        version: "generated-1",
        decisionIntervalMs: base.interval,
        hungerPerInterval: 100,
        wetnessPerInterval: 100,
        dryingPerInterval: 100,
        hungerWeight: 5000,
        shelterWeight: 5000,
      },
    });
  }
  const spaceEntries = [...(manifest.spaces as Json[])];
  for (const space of spaces)
    await add(spaceEntries, space.id, `spaces/${space.id}.json`, room(space.id));
  const versions = new Map(
    (manifest.archetypes as Json[]).map((entry) => [entry.id as string, entry.version]),
  );
  const actorEntries = [...(manifest.actors as Json[])];
  for (const thing of things)
    await add(actorEntries, thing.id, `actors/${thing.id}.json`, {
      id: thing.id,
      archetype: { id: thing.part.archetype, version: versions.get(thing.part.archetype) },
      traits: [],
      overrides: [],
      capabilities: [],
      placement: { space: { id: thing.place, version: 1 }, coordinates: [100n, 100n] },
    });
  const goal = spaces[spaces.length - 1]!.id;
  await add(policies, `${generator.id}.visitors`, `policies/${generator.id}.visitors.json`, {
    type: VISITOR_POLICY_TYPE,
    schemaVersion: 1,
    entrySpaceId: spaces[0]!.id,
    spaces: spaces.map(({ id, part, exits }) => ({
      id,
      name: part.name,
      description: part.description,
      exits,
      ...(part.denyEntry === undefined ? {} : { denyEntry: part.denyEntry }),
    })),
    entities: things.map(({ id, part }) => ({
      id,
      name: part.name,
      description: part.description,
    })),
    livingOnly: true,
    sharedGuests: true,
    maximumPlayers: 1,
    games: [
      {
        id: "journey",
        name: "Journey",
        about: "Reach the last place.",
        space: spaces[0]!.id,
        players: { min: 1, max: 1 },
        start: { on: "world" },
        endings: [
          {
            id: "arrival",
            name: "Arrival",
            how: "Reach the last place.",
            says: "You made it.",
            result: "win",
            when: { is: "player-in", space: goal },
            world: "stops",
          },
        ],
      },
    ],
  });
  manifest.spaces = spaceEntries;
  manifest.actors = actorEntries;
  manifest.policies = policies;
  manifest.facts = [
    ...spaces.flatMap(({ id, part }) => factEntries(id, part.facts)),
    ...things.flatMap(({ id, part }) => factEntries(id, part.facts)),
  ].sort((left, right) => byText(left.subject, right.subject) || byText(left.fact, right.fact));
  const source: MadeSource = { manifest, resources, dependencyArtifacts: [] };
  const preview = await previewSeedProjection(source, ports);
  if (!preview.ok) throw new Refused(preview.error);
  manifest.expectedSeedProjectionHash = preview.value.actual;
  return { source, placed };
}

/** The checks an authored world passes, in order: valid, every thing and place with facts, winnable. */
async function check(base: Base, source: MadeSource, checkGame: CheckMadeGame) {
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Refused(validated.error);
  const path = `policies/${base.generator.id}.visitors.json`;
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const lacking = checkFacts(validated.value.facts ?? [], policy)[0];
  if (lacking)
    throw new Refused(
      refusal(
        "MISSING_FACTS",
        `facts.${lacking.subject}`,
        `${lacking.subject} has no ${lacking.facts.join(", ")}`,
      ),
    );
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Refused(built.error);
  const seeded = await seedGenesis(
    { artifact: built.value.artifact, source: built.value.source },
    ports,
  );
  if (!seeded.ok) throw new Refused(seeded.error);
  const outcome = await checkGame(source, seeded.value);
  if (outcome.status !== "ok")
    throw new Refused(outcome.refusal ?? refusal("UNWINNABLE", "game", "the world cannot be won"));
  // The record describes one player's inputs. Seating belongs to the checker.
  const { walkthrough: route } = outcome.result as {
    walkthrough: { player: number; kind: string; exit: string }[];
  };
  const walkthrough = route.map(({ kind, exit }) => ({ kind, exit }));
  const bounds = base.generator.requires.walkthrough;
  if (bounds && (walkthrough.length < bounds.min || walkthrough.length > bounds.max))
    throw new Refused(
      refusal(
        "REQUIREMENT_UNMET",
        "generator.requires.walkthrough",
        `the shortest win takes ${walkthrough.length} turns, outside ${bounds.min} to ${bounds.max}`,
      ),
    );
  return {
    walkthrough,
    world: {
      contentHash: built.value.artifact.contentHash,
      bundleHash: seeded.value.bundle.bundleHash,
    },
  };
}

const refusedBy = (error: unknown) => {
  if (error instanceof Refused) return error.refusal;
  throw error;
};

/**
 * Makes a world from a generator pack and a seed with no model call. A seed whose world fails a check
 * is skipped and recorded, and the next seed is tried, up to the generator's `attempts` seeds in all;
 * only a world that passes every check is returned.
 */
export async function makeWorld(
  pack: SdkSource,
  seed: number,
  checkGame: CheckMadeGame,
): Promise<MakeResult> {
  const base = await readBase(pack);
  if (!("generator" in base)) return { ok: false, refusal: base, skipped: [] };
  const skipped: SkippedSeed[] = [];
  for (let attempt = 0; attempt < base.generator.attempts; attempt += 1) {
    const tried = seed + attempt;
    if (!Number.isSafeInteger(tried)) break;
    try {
      const { source, placed } = await compose(base, tried);
      const { walkthrough, world } = await check(base, source, checkGame);
      const record: MadeWorldRecord = {
        kind: MADE_WORLD_KIND,
        version: 1,
        seed: tried,
        generator: { id: base.generator.id, version: base.generator.version },
        maker: MAKER_VERSION,
        pack: base.pack,
        asked: seed,
        skipped,
        placed,
        walkthrough,
        world,
      };
      return { ok: true, source, record };
    } catch (error) {
      skipped.push({ seed: tried, refusal: refusedBy(error) });
    }
  }
  return {
    ok: false,
    refusal: refusal(
      "NO_SOUND_WORLD",
      "generator.attempts",
      `no seed from ${seed} made a world that passes the checks`,
    ),
    skipped,
  };
}

/** Remakes a recorded world from the pack and the record alone, and refuses one that differs. */
export async function replayMadeWorld(
  pack: SdkSource,
  record: MadeWorldRecord,
): Promise<{ ok: true; source: MadeSource } | { ok: false; refusal: Refusal }> {
  const base = await readBase(pack);
  if (!("generator" in base)) return { ok: false, refusal: base };
  const mismatch = (path: string, message: string) => ({
    ok: false as const,
    refusal: refusal("REPLAY_MISMATCH", path, message),
  });
  const shaped =
    typeof record === "object" &&
    record !== null &&
    Number.isSafeInteger(record.seed) &&
    record.seed >= 0 &&
    [record.generator, record.pack, record.world].every(
      (part) => typeof part === "object" && part !== null,
    );
  if (!shaped) return mismatch("record", `expected a ${MADE_WORLD_KIND} record`);
  if (record.kind !== MADE_WORLD_KIND || record.version !== 1 || record.maker !== MAKER_VERSION)
    return mismatch(
      "record.kind",
      `expected a version 1 ${MADE_WORLD_KIND} of maker ${MAKER_VERSION}`,
    );
  if (
    canonicalSerialize(record.generator) !==
    canonicalSerialize({ id: base.generator.id, version: base.generator.version })
  )
    return mismatch("record.generator", "the pack's generator differs from the recorded one");
  if (record.pack.contentHash !== base.pack.contentHash)
    return mismatch("record.pack.contentHash", "the pack differs from the recorded one");
  try {
    const { source } = await compose(base, record.seed);
    const built = await buildWorldPack(source, packPorts);
    if (!built.ok) return { ok: false, refusal: built.error };
    if (built.value.artifact.contentHash !== record.world.contentHash)
      return mismatch("record.world.contentHash", "the remade world differs from the recorded one");
    return { ok: true, source };
  } catch (error) {
    return { ok: false, refusal: refusedBy(error) };
  }
}

/** The made pack's files, byte for byte, in the `worlds/<dir>` layout. */
export function madeFiles(source: MadeSource): Record<string, Uint8Array> {
  return {
    "manifest.json": encodeResource(source.manifest),
    ...Object.fromEntries(
      Object.entries(source.resources).map(([path, bytes]) => [`resources/${path}`, bytes]),
    ),
  };
}
