import { CompositionError } from "@clockgrove/domain";
import { type ElementClassRecord, sortMaterials, unsortedMaterials } from "./elements.js";
import { WorldPackError, type WorldPackIssue } from "./errors.js";
import { type FactSubject, type PlainFactRecord, proposeFacts } from "./facts.js";
import {
  type MaterialClassRecord,
  type ResourceEntry,
  type ValidatedWorldPack,
  WORLD_PACK_BUILD_TOOL_VERSION,
  type WorldPackArtifactRef,
  type WorldPackPorts,
} from "./manifest/types.js";
import { classifyMaterials } from "./materials.js";
import { migrationSetEntries } from "./migrations.js";
import { deepFreeze } from "./validation/collections.js";
import { validateWorldPackSource } from "./validation/validate.js";

export type WorldPackResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: WorldPackIssue };

export interface WorldPackBuild {
  readonly artifact: WorldPackArtifactRef;
  /**
   * The class of each free-text physics material, sorted by material; `source` carries it as the
   * manifest's `materialClasses`.
   */
  readonly materialClasses: readonly MaterialClassRecord[];
  /**
   * The plain facts of things, bodies and places after proposals, sorted by subject then fact;
   * `source` carries it as the manifest's `facts`.
   */
  readonly facts: readonly PlainFactRecord[];
  /** Subjects skipped when the configured proposal budget ran out, in request order. */
  readonly missingFacts?: readonly Pick<FactSubject, "subject" | "facts">[];
  /** The element class of each material the facts name; `source` carries it as `elementClasses`. */
  readonly elementClasses: readonly ElementClassRecord[];
  /** The materials the facts name that no class sorts: the element rules leave them alone. */
  readonly unsortedMaterials: readonly string[];
  /**
   * The source this artifact was built from: the input with `manifest.materialClasses`,
   * `manifest.facts` and `manifest.elementClasses` set to the recorded classes and facts. Store and seed this one; rebuilding it decides nothing and gives this artifact.
   */
  readonly source: unknown;
  /** The exact canonical bytes whose SHA-256 values are recorded in the artifact. */
  readonly bytes: {
    readonly artifact: Uint8Array;
    readonly content: Uint8Array;
    readonly resourceManifest: Uint8Array;
    readonly assetManifest: Uint8Array;
    readonly migrationSet: Uint8Array;
  };
}

/** Total: every thrown value becomes a stable code and path; nothing escapes. */
function refusal(error: unknown): { readonly ok: false; readonly error: WorldPackIssue } {
  if (error instanceof WorldPackError || error instanceof CompositionError)
    return { ok: false, error: { code: error.code, path: error.path, message: error.message } };
  return {
    ok: false,
    error: { code: "MALFORMED_SOURCE", path: "manifest", message: "source could not be read" },
  };
}

export async function validateWorldPack(
  source: unknown,
  ports: WorldPackPorts,
): Promise<WorldPackResult<ValidatedWorldPack>> {
  try {
    const validated = await validateWorldPackSource(source, ports);
    if (validated.copyOf) await buildValidated(validated, source, ports);
    return { ok: true, value: validated.pack };
  } catch (error) {
    return refusal(error);
  }
}

const resourceRow = (field: string) => (entry: ResourceEntry) => ({
  field,
  id: entry.id,
  version: entry.version,
  path: entry.path,
  sha256: entry.sha256,
});

async function assemble(
  pack: ValidatedWorldPack,
  materialClasses: readonly MaterialClassRecord[],
  facts: readonly PlainFactRecord[],
  elementClasses: readonly ElementClassRecord[],
  publishedPolicyHash: string | undefined,
  source: unknown,
  ports: WorldPackPorts,
): Promise<WorldPackBuild> {
  const hashed = async (document: unknown) => {
    const bytes = ports.canonicalBytes(document);
    return { bytes, digest: await ports.sha256(bytes) };
  };
  const resourceManifest = await hashed({
    kind: "clockgrove.world-pack.resource-manifest",
    version: 1,
    resources: [
      ...pack.archetypes.map(resourceRow("archetypes")),
      ...pack.traits.map(resourceRow("traits")),
      ...pack.actors.map(resourceRow("actors")),
      ...pack.policies.map(resourceRow("policies")),
      ...pack.cognitiveSeeds.map(resourceRow("cognitiveSeeds")),
      ...pack.spaces.map(resourceRow("spaces")),
      ...pack.ruleEntries.map(resourceRow("rules")),
    ],
  });
  const assetManifest = await hashed({
    kind: "clockgrove.world-pack.asset-manifest",
    version: 1,
    assets: pack.assets,
    ...(pack.cueBindings ? { cueBindings: pack.cueBindings } : {}),
  });
  const migrationSet = await hashed({
    kind: "clockgrove.world-pack.migration-set",
    version: 1,
    migrations: migrationSetEntries(pack.migrations),
  });
  const reference = {
    packId: pack.id,
    version: pack.version,
    engineCompatibility: pack.engineCompatibility,
    resourceManifestHash: resourceManifest.digest,
    assetManifestHash: assetManifest.digest,
    migrationSetHash: migrationSet.digest,
    buildToolVersion: WORLD_PACK_BUILD_TOOL_VERSION,
  };
  const recorded = recordedSource(source, materialClasses, facts, elementClasses);
  // Genesis identities exclude contentHash, which itself commits to the projection.
  if (!pack.expectedSeedProjectionHash) {
    if (!ports.seedProjection)
      throw new WorldPackError(
        "MISSING_FIELD",
        "ports.seedProjection",
        "building source requires simulator genesis",
      );
    const applied =
      materialClasses.length !== (pack.materialClasses?.length ?? 0) ||
      facts.length !== (pack.facts?.length ?? 0) ||
      elementClasses.length !== (pack.elementClasses?.length ?? 0)
        ? (await validateWorldPackSource(recorded, ports)).pack
        : pack;
    const expectedSeedProjectionHash = await ports.seedProjection(
      applied,
      { ...reference, contentHash: "0".repeat(64) },
      recorded,
    );
    Object.assign(pack, { expectedSeedProjectionHash });
  }
  const content = await hashed({
    kind: "clockgrove.world-pack.content",
    version: 1,
    schemaVersion: pack.schemaVersion,
    id: pack.id,
    packVersion: pack.version,
    engineCompatibility: pack.engineCompatibility,
    buildToolVersion: WORLD_PACK_BUILD_TOOL_VERSION,
    dependencies: pack.dependencies,
    components: pack.components,
    resourceManifestHash: resourceManifest.digest,
    assetManifestHash: assetManifest.digest,
    migrationSetHash: migrationSet.digest,
    randomStreams: pack.randomStreams,
    expectedSeedProjectionHash: pack.expectedSeedProjectionHash,
    ...(pack.openingRun ? { openingRun: pack.openingRun } : {}),
    clockPolicy: pack.clockPolicy,
    capabilities: pack.capabilities,
    seedCommands: pack.seedCommands,
    behaviorPolicy: pack.behaviorPolicy,
    ...(materialClasses.length ? { materialClasses } : {}),
    ...(facts.length ? { facts } : {}),
    ...(elementClasses.length ? { elementClasses } : {}),
    // So a published copy, whose policy can't match its own hash, still proves what it says.
    ...(publishedPolicyHash !== undefined ? { publishedPolicyHash } : {}),
  });
  const artifact: WorldPackArtifactRef = Object.freeze({
    ...reference,
    contentHash: content.digest,
  });
  return Object.freeze({
    artifact,
    materialClasses: Object.freeze(materialClasses.map((entry) => Object.freeze({ ...entry }))),
    facts: deepFreeze(facts.map((entry) => ({ ...entry }))),
    elementClasses: deepFreeze(elementClasses.map((entry) => ({ ...entry }))),
    unsortedMaterials: Object.freeze(unsortedMaterials(facts, elementClasses)),
    source: pinnedSource(recorded, pack),
    bytes: Object.freeze({
      artifact: ports.canonicalBytes(artifact),
      content: content.bytes,
      resourceManifest: resourceManifest.bytes,
      assetManifest: assetManifest.bytes,
      migrationSet: migrationSet.bytes,
    }),
  });
}

/**
 * `source` with its manifest's `materialClasses`, `facts` and `elementClasses` replaced by the
 * records that are not empty; as it is when all are empty.
 */
function recordedSource(
  source: unknown,
  record: readonly MaterialClassRecord[],
  facts: readonly PlainFactRecord[],
  elementClasses: readonly ElementClassRecord[],
): unknown {
  if (record.length === 0 && facts.length === 0 && elementClasses.length === 0) return source;
  const { manifest, ...rest } = source as { manifest: Record<string, unknown> };
  return {
    ...rest,
    manifest: {
      ...manifest,
      ...(record.length ? { materialClasses: record.map((entry) => ({ ...entry })) } : {}),
      ...(facts.length ? { facts: facts.map((entry) => ({ ...entry })) } : {}),
      ...(elementClasses.length
        ? { elementClasses: elementClasses.map((entry) => ({ ...entry })) }
        : {}),
    },
  };
}

/** Pin exact resource digests, including migrations, only in the built copy. */
function pinnedSource(source: unknown, pack: ValidatedWorldPack) {
  const { manifest, ...rest } = source as { manifest: Record<string, unknown> };
  const pinned = {
    ...manifest,
    expectedSeedProjectionHash: pack.expectedSeedProjectionHash,
  } as Record<string, unknown>;
  for (const field of [
    "actors",
    "archetypes",
    "traits",
    "spaces",
    "rules",
    "cognitiveSeeds",
    "policies",
    "migrations",
  ] as const) {
    const entries = field === "rules" ? pack.ruleEntries : pack[field];
    const byPath = new Map(entries.map((entry) => [entry.path, entry.sha256]));
    pinned[field] = (manifest[field] as ResourceEntry[]).map((entry) => ({
      ...entry,
      sha256: byPath.get(entry.path),
    }));
  }
  return { ...rest, manifest: pinned };
}

async function buildValidated(
  validated: Awaited<ReturnType<typeof validateWorldPackSource>>,
  source: unknown,
  ports: WorldPackPorts,
): Promise<WorldPackBuild> {
  const materialClasses = await classifyMaterials(
    validated.freeTextMaterials,
    validated.materialClasses,
    ports.materialDecision,
  );
  const missing: Pick<FactSubject, "subject" | "facts">[] = [];
  const facts = await proposeFacts(
    validated.factSubjects,
    validated.facts,
    ports.factProposal,
    missing,
  );
  validated.checkProposedFacts?.(facts);
  const elementClasses = await sortMaterials(facts, validated.elementClasses, ports.materialSort);
  const { pack, copyOf, publishedPolicyHash } = validated;
  const built = await assemble(
    pack,
    materialClasses,
    facts,
    elementClasses,
    publishedPolicyHash,
    source,
    ports,
  );
  if (copyOf && built.artifact.contentHash !== copyOf.builtAs) throw copyOf.refusal;
  return missing.length ? Object.freeze({ ...built, missingFacts: deepFreeze(missing) }) : built;
}

/** Validates complete source and builds the immutable, content-addressed artifact reference. */
export async function buildWorldPack(
  source: unknown,
  ports: WorldPackPorts,
): Promise<WorldPackResult<WorldPackBuild>> {
  try {
    return {
      ok: true,
      value: await buildValidated(await validateWorldPackSource(source, ports), source, ports),
    };
  } catch (error) {
    return refusal(error);
  }
}

/**
 * `validateWorldPack` and then `buildWorldPack` of the same source, validating it once: the first
 * refusal of the two, or both values.
 */
export async function validateAndBuildWorldPack(
  source: unknown,
  ports: WorldPackPorts,
): Promise<WorldPackResult<{ readonly pack: ValidatedWorldPack; readonly build: WorldPackBuild }>> {
  try {
    const validated = await validateWorldPackSource(source, ports);
    return {
      ok: true,
      value: { pack: validated.pack, build: await buildValidated(validated, source, ports) },
    };
  } catch (error) {
    return refusal(error);
  }
}
