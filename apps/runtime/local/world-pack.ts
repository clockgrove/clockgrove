// A world pack's source, built artifact, genesis birth and scope, from the pack toolchain alone (SDK,
// simulator, kernel). `pnpm world:deploy` checks a pack can be provisioned through this module
// before any build, without loading the runtime's provisioning, persistence or Workflows; local
// worlds and a hosted environment's provisioning (./hosted-fixture.ts) read their packs through it.
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { initializeNamedRandomStreams, sha256Hex } from "@clockgrove/kernel";
import {
  createSimulatorPackPorts,
  type PrivateGameDefinition,
  previewSeedProjection,
} from "@clockgrove/simulator";
import {
  buildWorldPack,
  decodeResource,
  namedMediaFiles,
  type PackMedia,
  parseVisitorPolicy,
  VISITOR_POLICY_TYPE,
  validateWorldPack,
  type WorldPackIssue,
} from "@clockgrove/world-pack-sdk";
import { readPackDirectory, sdkSource } from "../../../packages/simulator/cli/pack-source.js";
import { sharedFeatures } from "../src/guest-tools/shared-features.js";
import { seedProvisioningBirth } from "../src/provisioning-birth.js";
import { rewriteFixture, showcaseVariant } from "./showcase.js";

declare const CLOCKGROVE_STANDALONE: boolean;
export const standalone = typeof CLOCKGROVE_STANDALONE !== "undefined" && CLOCKGROVE_STANDALONE;

/** The fixture world's pack. */
export const FIXTURE_PACK = path.resolve(
  import.meta.dirname,
  standalone ? "../../examples/reference" : "../../../worlds/fixture/reference",
);

/**
 * A refusal the world helpers raise themselves (here and in ./hosted-fixture.ts); its message names
 * the cause and holds no secret, so the deploy prints it.
 */
export class WorldRefusal extends Error {
  override readonly name = "WorldRefusal";
}

const hashPorts = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };

/** A pack's refusal by its code; for a thing's file, also the message, which names both. */
const refusedFor = ({ code, path: at, message }: WorldPackIssue) =>
  /\.media\.(?:file|assetId)$/u.test(at) ? `${code}: ${message}` : code;

interface PackSource {
  readonly openingBytes?: Uint8Array;
  readonly manifest: Record<string, unknown>;
  readonly resources: Readonly<Record<string, Uint8Array>>;
  readonly media?: Readonly<Record<string, PackMedia>>;
  readonly dependencyArtifacts: readonly unknown[];
}

interface RandomStreamDeclaration {
  readonly name: string;
  readonly seed: string;
  readonly state: readonly number[];
  readonly draws: number;
}

export async function isReferenceShowcase(pack: string, scenario?: string): Promise<boolean> {
  return scenario === "showcase" && (await realpath(pack)) === (await realpath(FIXTURE_PACK));
}

/**
 * The pack's source, with every declared random stream reseeded from `seed` (the kernel's
 * installation seeding) and the seed projection hash that seeding gives, when a seed is given.
 */
export async function localWorldSource(
  pack: string,
  seed?: string,
  scenario?: string,
): Promise<PackSource> {
  const original = sdkSource(await readPackDirectory(pack));
  const source: PackSource = (await isReferenceShowcase(pack, scenario))
    ? rewriteFixture(original, showcaseVariant)
    : (original as PackSource);
  if (Object.hasOwn(source.manifest, "openingRun")) {
    if (seed !== undefined)
      throw new WorldRefusal("build the opening run with the chosen seed before installing it");
    const openingBytes = await readFile(path.join(pack, "opening-run.json")).catch(() => {
      throw new WorldRefusal("cannot read opening-run.json from the built pack");
    });
    return { ...source, openingBytes };
  }
  if (seed === undefined) return source;
  if (seed.length === 0) throw new WorldRefusal("--seed must not be empty");
  const streams = (source.manifest.randomStreams ?? []) as readonly RandomStreamDeclaration[];
  const seeded = initializeNamedRandomStreams(
    { version: 1, seed },
    streams.map((stream) => stream.name),
  );
  const manifest = {
    ...source.manifest,
    randomStreams: streams.map((stream) => ({
      ...stream,
      seed,
      state: (seeded[stream.name]?.state ?? []).map(Number),
      draws: 0,
    })),
  };
  const preview = await previewSeedProjection({ ...source, manifest }, hashPorts);
  if (!preview.ok)
    throw new WorldRefusal(`the pack cannot be seeded: ${refusedFor(preview.error)}`);
  return { ...source, manifest: { ...manifest, expectedSeedProjectionHash: preview.value.actual } };
}

/**
 * The files the pack in `directory` carries for its things' photographs, recordings and films, for
 * its deploy to give the world's world.
 */
export async function packMediaFiles(directory: string) {
  const files = await readPackDirectory(directory);
  if (namedMediaFiles(files.resources).length === 0) return [];
  const validated = await validateWorldPack(sdkSource(files), createSimulatorPackPorts(hashPorts));
  if (!validated.ok) throw new WorldRefusal(`the pack is invalid: ${refusedFor(validated.error)}`);
  return (validated.value.mediaFiles ?? []).map(({ assetId, path: file, mediaType }) => ({
    assetId,
    path: file,
    mediaType,
    bytes: files.media![file]!.bytes,
  }));
}

/** Transport bytes are separate from the SDK's closed resource inventory. */
export function packInput({ openingBytes: _private, ...source }: PackSource) {
  return source;
}

/** The world a pack source seeds: its built artifact and genesis birth. */
export async function localWorldBirth(source: PackSource) {
  const built = await buildWorldPack(packInput(source), createSimulatorPackPorts(hashPorts));
  if (!built.ok) throw new WorldRefusal(`the pack does not build: ${refusedFor(built.error)}`);
  const { artifact } = built.value;
  const pinned = {
    ...(built.value.source as PackSource),
    ...(source.openingBytes && { openingBytes: source.openingBytes }),
  };
  const seeded = await seedProvisioningBirth(artifact, pinned);
  if (!seeded.ok) throw new WorldRefusal(`the pack cannot be seeded: ${seeded.refusal.code}`);
  return { artifact, birth: seeded.birth };
}

type WorldBirth = Awaited<ReturnType<typeof localWorldBirth>>["birth"];

/**
 * The bytes a private game definition is published and verified as: the JSON of its canonical node,
 * since its genesis state holds bigints. `decodeCanonicalNode(JSON.parse(text))` reads it back.
 */
export const serializePrivateGameDefinition = (definition: PrivateGameDefinition): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(encodeCanonicalNode(definition)));

/**
 * The private game a pack's visitor policy defines, over its genesis state, and the sha256 hex of
 * its serialized bytes; undefined when the pack declares no visitor policy. `birth` is the
 * source's genesis birth when the caller has already seeded it.
 */
export async function privateGameDefinition(
  source: PackSource,
  birth?: WorldBirth,
): Promise<{ readonly definition: PrivateGameDefinition; readonly digest: string } | undefined> {
  const seeded = birth ?? (await localWorldBirth(source)).birth;
  for (const resource of seeded.resources) {
    if (resource.kind !== "policies") continue;
    const policy = decodeResource(resource.bytes, resource.path);
    if (
      !policy ||
      typeof policy !== "object" ||
      !("type" in policy) ||
      policy.type !== VISITOR_POLICY_TYPE
    )
      continue;
    const validated = await validateWorldPack(
      packInput(source),
      createSimulatorPackPorts(hashPorts),
    );
    if (!validated.ok) throw new WorldRefusal(`the pack is invalid: ${validated.error.code}`);
    const parsed = parseVisitorPolicy(policy);
    const definition: PrivateGameDefinition & { policy: { sharedFeatures: readonly string[] } } = {
      state: seeded.state,
      // Only a game with holdings deals from the recorded state, so only its digest names it.
      ...(parsed.game?.holdings && { randomState: seeded.randomState }),
      policy: {
        ...parsed,
        sharedFeatures: sharedFeatures(
          parsed,
          validated.value.behaviorPolicy,
          seeded.state.elements !== undefined,
          parsed.privateGuests ?? parsed.sharedGuests ?? false,
        ),
        spaceDefinitions: validated.value.spaces,
        ...(validated.value.facts ? { facts: validated.value.facts } : {}),
        ...(validated.value.elementClasses
          ? { elementClasses: validated.value.elementClasses }
          : {}),
      },
    };
    return { definition, digest: sha256Hex(serializePrivateGameDefinition(definition)) };
  }
  return undefined;
}

/** The pack's source, artifact and birth, refused when it declares no space. */
export async function packWorld(pack: string) {
  const source = await localWorldSource(pack);
  const { artifact, birth } = await localWorldBirth(source);
  const firstSpace = birth.spaces[0]?.spaceId;
  if (firstSpace === undefined) throw new WorldRefusal("the pack declares no space");
  return { source, artifact, birth, firstSpace };
}

/** The scope of the world `pack` seeds, at its first space. */
export async function worldScope(pack: string): Promise<{
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
}> {
  const { birth, firstSpace } = await packWorld(pack);
  const { tenantId, worldId, timelineId } = birth.world;
  return { tenantId, worldId, timelineId, spaceId: firstSpace };
}

export const fixtureWorldScope = () => worldScope(FIXTURE_PACK);
