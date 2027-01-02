import {
  type CommandId,
  decodeAttributionEnvelope,
  decodeExecutionContextRef,
} from "@clockgrove/contracts";
import {
  type ArchetypeDefinition,
  amountsDisagreement,
  boundaryExchangeDisagreement,
  canBraceAt,
  compareUtf16,
  confrontationDisagreement,
  createDefinitionRegistry,
  createEmptyCommons,
  createInitialComponentRegistry,
  createWorldState,
  DomainValidationError,
  deriveComfort,
  deriveEnvironmentState,
  deriveLifecycleStage,
  type EffectiveObject,
  EnvironmentValidationError,
  ecologyDisagreement,
  environmentDisagreement,
  hasCharacter,
  initialBoundaryExchanges,
  initialPlotClaims,
  initialPlots,
  initialSurfaceState,
  initialTrades,
  initialWorldProcesses,
  isCharacter,
  lifecycleDisagreement,
  lifecycleForKind,
  type NamedRandomState,
  type PersonFacts,
  packOfPlace,
  plantStageIndex,
  plotDisagreement,
  plotOwnerDisagreement,
  projectEffectiveObjectsToWorldState,
  resolveEffectiveObject,
  SCRIPTED_COGNITION_VERSION,
  type ScriptedCognitionState,
  type ScriptedEntry,
  scriptedCognitionDisagreement,
  splitIntoPlaces,
  surfaceDisagreement,
  type TraitDefinition,
  tradeDisagreement,
  validateScriptedCognition,
  type WorldBehaviorPack,
  type WorldState,
  wellbeingDisagreement,
  workDisagreement,
  worldProcessDisagreement,
} from "@clockgrove/domain";
import {
  canonicalBytes,
  canRepeatAct,
  checkWholeWorld,
  createDeterministicIdSource,
  createWorldSchedules,
  executeWorldKernel,
  initialWorldElements,
  locateSupports,
  schedulesOfPlace,
  serializeNamedRandomState,
  simulationTimeMs,
  TIMED_ACT_KINDS,
  VISITOR_ACT_KINDS,
  type WorldCommand,
  type WorldKernelInput,
  worldRegistryIdentity,
  worldStateFingerprint,
} from "@clockgrove/kernel";
import {
  type ActorDefinitionDocument,
  type ActorPlacement,
  type DefinitionRef,
  decodeResource,
  parseVisitorPolicy,
  type ValidatedWorldPack,
  VISITOR_POLICY_TYPE,
  validateAndBuildWorldPack,
  WORLD_PACK_ENGINE_VERSION,
  type WorldPackArtifactRef,
  WorldPackError,
  type WorldPackLimits,
  type WorldPackPorts,
} from "@clockgrove/world-pack-sdk";
import { GENESIS_BUNDLE_KIND, SIMULATOR_VERSION } from "./constants.js";
import { deepFreeze, isRecord } from "./scenario/support.js";

/** What seeding needs: lowercase hexadecimal SHA-256 of exact bytes, and any raised pack limits. */
export interface SimulatorPorts {
  sha256(bytes: Uint8Array): Promise<string>;
  /**
   * The world owner's raises of the pack size limits (`DEFAULT_WORLD_PACK_LIMITS`), applied when the
   * pack is built, validated and seeded. Build and seed with the same raises: absent keeps the defaults.
   */
  readonly packLimits?: Partial<WorldPackLimits>;
}

export interface SeedRefusal {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

/**
 * A failed seeding. `defect` is true only when an exception that is not a refusal was caught (an internal
 * defect or a failing port); `error` is then the generic `MALFORMED_INPUT` catch-all. Refusals omit it.
 */
export interface SeedFailure {
  readonly ok: false;
  readonly error: SeedRefusal;
  readonly defect?: true;
}

export type SeedResult<T> = { readonly ok: true; readonly value: T } | SeedFailure;

export interface GenesisBundle {
  readonly kind: typeof GENESIS_BUNDLE_KIND;
  readonly version: 1;
  readonly simulatorVersion: string;
  readonly engineVersion: string;
  readonly artifact: WorldPackArtifactRef;
  readonly world: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly timelineId: string;
    readonly partitionId: string;
  };
  readonly clock: unknown;
  readonly cognitiveSeeds: readonly unknown[];
  readonly genesisCommandId: string;
  readonly seedCommands: readonly {
    readonly key: string;
    readonly type: string;
    readonly version: number;
    readonly commandId: string;
  }[];
  readonly events: readonly unknown[];
  readonly decisionTraces: readonly unknown[];
  readonly schedules: readonly unknown[];
  readonly counters: {
    readonly seedCommands: number;
    readonly events: number;
    readonly schedules: number;
  };
  readonly state: WorldState;
  readonly initialStateHash: string;
  readonly seedProjection: { readonly expected: string; readonly actual: string };
  readonly randomState: string;
  readonly finalStateHash: string;
  readonly bundleHash: string;
}

export interface SeedGenesisValue {
  readonly bundle: GenesisBundle;
  readonly bytes: Uint8Array;
}

/**
 * The kernel behaviour pack of a validated pack (its identity, content hash, archetypes and policy), or
 * null when the pack has no behaviour policy.
 */
export function behaviorPackOf(
  pack: ValidatedWorldPack,
  artifact: WorldPackArtifactRef,
): WorldBehaviorPack | null {
  const policy = pack.behaviorPolicy;
  if (policy === null) return null;
  return {
    schemaVersion: 1,
    packId: pack.id,
    packVersion: pack.version,
    contentHash: artifact.contentHash,
    archetypes: pinnedArchetypes(pack),
    policy,
  };
}

/** The pack's pinned archetypes, `id@version`, as the kernel names them. */
export function pinnedArchetypes(pack: ValidatedWorldPack): readonly string[] {
  return pack.archetypes.map((entry) => `${entry.id}@${entry.version}`);
}

class Refusal extends Error {
  constructor(
    readonly code: string,
    readonly path: string,
    message: string,
  ) {
    super(message);
  }
}

function refuse(code: string, path: string, message: string): never {
  throw new Refusal(code, path, message);
}

function toRefusal(error: unknown): SeedFailure {
  if (error instanceof Refusal)
    return { ok: false, error: { code: error.code, path: error.path, message: error.message } };
  return {
    ok: false,
    error: { code: "MALFORMED_INPUT", path: "input", message: "seeding could not be completed" },
    defect: true,
  };
}

/** Ports for building artifacts that `seedGenesis` accepts. */
export function createSimulatorPackPorts(ports: SimulatorPorts): WorldPackPorts {
  return {
    canonicalBytes,
    async seedProjection(pack, artifact, source) {
      try {
        checkPolicy(pack);
        return (await execute(pack, artifact, ports, source)).projection;
      } catch (error) {
        if (error instanceof Refusal)
          throw new WorldPackError(error.code, error.path, error.message);
        throw error;
      }
    },
    sha256: (bytes) => ports.sha256(bytes),
    commandCatalog: worldRegistryIdentity().commands.map(([type, version]) => ({ type, version })),
    visitorActs: TIMED_ACT_KINDS,
    canRepeatAct,
    visitorActKinds: VISITOR_ACT_KINDS,
    eventCatalog: worldRegistryIdentity().events.map(([type]) => type),
    ...(ports.packLimits === undefined ? {} : { limits: ports.packLimits }),
  };
}

const ARTIFACT_FIELDS = [
  "packId",
  "version",
  "contentHash",
  "engineCompatibility",
  "resourceManifestHash",
  "assetManifestHash",
  "migrationSetHash",
  "buildToolVersion",
] as const;

function readArtifact(value: unknown): WorldPackArtifactRef {
  if (!isRecord(value))
    return refuse("MALFORMED_INPUT", "input.artifact", "artifact must be a record");
  for (const key of Object.keys(value))
    if (!(ARTIFACT_FIELDS as readonly string[]).includes(key))
      refuse("UNKNOWN_FIELD", `input.artifact.${key}`, "unknown artifact field");
  for (const field of ARTIFACT_FIELDS) {
    if (!Object.hasOwn(value, field))
      refuse("MISSING_FIELD", `input.artifact.${field}`, "missing artifact field");
    if (typeof value[field] !== "string")
      refuse("MALFORMED_INPUT", `input.artifact.${field}`, "artifact field must be a string");
  }
  return value as unknown as WorldPackArtifactRef;
}

function readInput(input: unknown): { artifact: WorldPackArtifactRef; source: unknown } {
  if (!isRecord(input)) return refuse("MALFORMED_INPUT", "input", "input must be a record");
  for (const key of Object.keys(input))
    if (key !== "artifact" && key !== "source")
      refuse("UNKNOWN_FIELD", `input.${key}`, "unknown input field");
  if (!Object.hasOwn(input, "artifact"))
    refuse("MISSING_FIELD", "input.artifact", "artifact is required");
  if (!Object.hasOwn(input, "source"))
    refuse("MISSING_FIELD", "input.source", "source is required");
  return { artifact: readArtifact(input.artifact), source: input.source };
}

const RANGE =
  /^>=(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*) <(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

function checkEngine(range: string): void {
  const path = "artifact.engineCompatibility";
  const match = RANGE.exec(range);
  if (match === null)
    return refuse("MALFORMED_INPUT", path, "engine compatibility must be '>=A.B.C <D.E.F'");
  const numbers = match.slice(1).map(Number);
  const engine = WORLD_PACK_ENGINE_VERSION.split(".").map(Number);
  const order = (left: number[], right: number[]): number => {
    for (let index = 0; index < 3; index++) {
      const difference = (left[index] ?? 0) - (right[index] ?? 0);
      if (difference !== 0) return difference;
    }
    return 0;
  };
  if (order(engine, numbers.slice(0, 3)) < 0 || order(engine, numbers.slice(3, 6)) >= 0)
    refuse("ENGINE_INCOMPATIBLE", path, `engine ${WORLD_PACK_ENGINE_VERSION} is outside ${range}`);
}

function assertData(value: unknown, path: string, depth = 0): void {
  if (depth > 64) refuse("INVALID_SEED_COMMAND", path, "payload is nested too deeply");
  if (value === null) return;
  switch (typeof value) {
    case "string":
    case "boolean":
    case "bigint":
      return;
    case "number":
      if (!Number.isFinite(value))
        refuse("INVALID_SEED_COMMAND", path, "payload number must be finite");
      return;
    case "object": {
      if (Array.isArray(value)) {
        value.forEach((item, index) => assertData(item, `${path}[${index}]`, depth + 1));
        return;
      }
      if (!isRecord(value)) refuse("INVALID_SEED_COMMAND", path, "payload must be plain data");
      for (const key of Object.keys(value)) assertData(value[key], `${path}.${key}`, depth + 1);
      return;
    }
    default:
      refuse("INVALID_SEED_COMMAND", path, "payload must be plain data");
  }
}

interface Prepared {
  readonly pack: ValidatedWorldPack;
  readonly artifact: WorldPackArtifactRef;
}

/** SDK build of `source` (refusals pass through) and the policy gates that precede execution. */
async function prepare(source: unknown, packPorts: WorldPackPorts): Promise<Prepared> {
  const prepared = await validateAndBuildWorldPack(source, packPorts);
  if (!prepared.ok)
    throw new Refusal(prepared.error.code, prepared.error.path, prepared.error.message);
  return { pack: prepared.value.pack, artifact: prepared.value.build.artifact };
}

function checkPolicy(pack: ValidatedWorldPack): void {
  if (pack.behaviorPolicy === null && pack.seedCommands.length > 0)
    refuse("MISSING_BEHAVIOR_POLICY", "manifest.policies", "seed commands need a behaviour policy");
}

const SCRIPTED_SEED_TYPE = "clockgrove.scripted-cognition";
const SCRIPTED_SEED_FIELDS = ["type", "schemaVersion", "entries"];

interface ScriptedSeeds {
  readonly state: ScriptedCognitionState;
  /** For each merged entry, the manifest index of its seed and its index within that seed. */
  readonly origins: readonly { readonly seed: number; readonly entry: number }[];
}

/** Facts read from the manifest and resources that the validated pack does not keep in order. */
interface SourceFacts {
  readonly commons?: NonNullable<WorldState["commons"]>;
  readonly fire: boolean;
  readonly waterSensitiveLights: ReadonlySet<string>;
  readonly firstRounds: ReadonlyMap<string, number>;
  readonly protectedThings: ReadonlySet<string>;
  readonly covers: NonNullable<WorldState["fastenings"]>["braces"];
  readonly ties: Parameters<typeof initialWorldElements>[4];
  readonly waters: Parameters<typeof initialWorldElements>[3];
  /** What each fastening on a thing is on. */
  readonly latches: ReadonlyMap<string, string>;
  readonly scripted: ScriptedSeeds | undefined;
  readonly actorLoc: ReadonlyMap<string, string>;
  readonly structure?: NonNullable<WorldState["structure"]>;
  /** What each character knows how to do as the world begins, by the visitor policy. */
  readonly known: ReadonlyMap<string, PersonFacts>;
}

/** Reads initial knowledge, supports and fire settings from the validated visitor policy. */
function readVisitorFacts(
  policies: readonly { readonly path: string }[],
  resources: Record<string, Uint8Array>,
): Pick<
  SourceFacts,
  | "commons"
  | "firstRounds"
  | "protectedThings"
  | "known"
  | "fire"
  | "waterSensitiveLights"
  | "structure"
  | "waters"
  | "latches"
  | "ties"
  | "covers"
> {
  let commons: WorldState["commons"];
  let structure: WorldState["structure"];
  const firstRounds = new Map<string, number>();
  const protectedThings = new Set<string>();
  let fire = false;
  const waterSensitiveLights = new Set<string>();
  let covers: SourceFacts["covers"] = [];
  let ties: SourceFacts["ties"];
  let waters: SourceFacts["waters"];
  let latches: SourceFacts["latches"] = new Map();
  const known = new Map<string, PersonFacts>();
  policies.forEach(({ path }, index) => {
    const policy = decodeResource(resources[path]!, path);
    if (!isRecord(policy) || policy.type !== VISITOR_POLICY_TYPE) return;
    const at = `manifest.policies[${index}]`;
    const visitor = parseVisitorPolicy(policy, at);
    if (visitor.commons?.settings.length)
      commons = {
        ...createEmptyCommons(),
        settings: visitor.commons.settings
          .map(({ id, initial }) => ({ settingId: id, optionId: initial }))
          .sort((a, b) => compareUtf16(a.settingId, b.settingId)),
      };
    for (const round of visitor.residentRounds ?? [])
      if (!round.learnFromDrops) firstRounds.set(round.actorId, round.intervalMs);
    structure = visitor.structure ?? structure;
    fire = visitor.fire === true;
    for (const item of visitor.entities) {
      if (item.protected) protectedThings.add(item.id);
      if (item.light?.waterSensitive ?? item.light?.flame) waterSensitiveLights.add(item.id);
    }
    covers = visitor.spaces.flatMap((space) =>
      space.exits.flatMap((exit) =>
        (exit.way?.covers ?? []).map((objectId) => ({
          objectId,
          spaceId: space.id,
          exit: exit.name,
        })),
      ),
    );
    ties = visitor.fastenings?.flatMap(({ id, on, to, fastened }) =>
      "entityId" in on && to !== undefined ? [{ id, objectId: on.entityId, to, fastened }] : [],
    );
    latches = new Map(
      visitor.fastenings?.flatMap(({ id, on }) => ("entityId" in on ? [[id, on.entityId]] : [])),
    );
    waters = visitor.waters?.map(({ driver, ...body }) => ({
      ...body,
      phase: 0,
      driver:
        typeof driver === "string"
          ? driver
          : {
              ...driver,
              fastened: visitor.fastenings!.find((f) => f.id === driver.fasteningId)!.fastened,
            },
    }));
    for (const { id, knownBy = [], learnedBy = [] } of visitor.knowHow ?? []) {
      function give(
        who: string,
        cause?: NonNullable<PersonFacts["startingLessons"]>[number]["cause"],
      ) {
        const prior = known.get(who);
        known.set(who, {
          ...prior,
          knowHow: [...(prior?.knowHow ?? []), id].sort(compareUtf16),
          ...(cause && {
            startingLessons: [...(prior?.startingLessons ?? []), { id, cause }].sort((a, b) =>
              compareUtf16(a.id, b.id),
            ),
          }),
        });
      }
      for (const who of knownBy) give(who);
      for (const { actorId, cause } of learnedBy) give(actorId, cause);
    }
  });
  return {
    known,
    firstRounds,
    protectedThings,
    waterSensitiveLights,
    fire,
    waters,
    latches,
    ties,
    covers,
    ...(commons && { commons }),
    ...(structure && { structure }),
  };
}

function readSourceFacts(pack: ValidatedWorldPack, source: unknown): SourceFacts {
  const { manifest, resources } = source as {
    manifest: {
      actors?: { id: string }[];
      cognitiveSeeds?: { path: string }[];
      policies?: { path: string }[];
    };
    resources: Record<string, Uint8Array>;
  };
  const actorLoc = new Map<string, string>();
  (manifest.actors ?? []).forEach((entry, index) =>
    actorLoc.set(entry.id, `manifest.actors[${index}]`),
  );

  const merged: { entry: ScriptedEntry; seed: number; index: number }[] = [];
  const refs = new Map<string, string>();
  const policy = pack.behaviorPolicy;
  let last = -1;
  for (const [seedIndex, seedEntry] of (manifest.cognitiveSeeds ?? []).entries()) {
    const document = decodeResource(resources[seedEntry.path] as Uint8Array, seedEntry.path);
    if (!isRecord(document) || document.type !== SCRIPTED_SEED_TYPE) continue;
    const at = `manifest.cognitiveSeeds[${seedIndex}]`;
    if (policy === null || policy.utility === undefined)
      refuse("INVALID_COGNITIVE_SEED", at, "scripted cognition needs a utility policy");
    for (const key of Object.keys(document).sort(compareUtf16))
      if (!SCRIPTED_SEED_FIELDS.includes(key))
        refuse("INVALID_COGNITIVE_SEED", `${at}#${key}`, "unknown scripted cognition field");
    for (const key of SCRIPTED_SEED_FIELDS)
      if (!Object.hasOwn(document, key))
        refuse("INVALID_COGNITIVE_SEED", `${at}#${key}`, "missing scripted cognition field");
    if (document.schemaVersion !== SCRIPTED_COGNITION_VERSION)
      refuse("INVALID_COGNITIVE_SEED", `${at}#schemaVersion`, "unsupported schema version");
    if (!Array.isArray(document.entries))
      refuse("INVALID_COGNITIVE_SEED", `${at}#entries`, "entries must be an array");
    try {
      validateScriptedCognition({
        schemaVersion: SCRIPTED_COGNITION_VERSION,
        source: "scripted",
        entries: document.entries,
      });
    } catch (error) {
      if (error instanceof EnvironmentValidationError)
        return refuse("INVALID_COGNITIVE_SEED", `${at}#${error.path}`, error.message);
      throw error;
    }
    for (const [index, entry] of (document.entries as ScriptedEntry[]).entries()) {
      if (refs.has(entry.ref))
        refuse(
          "INVALID_COGNITIVE_SEED",
          `${at}#entries[${index}]`,
          "ref is already seeded by another entry",
        );
      refs.set(entry.ref, at);
      merged.push({ entry, seed: seedIndex, index });
    }
    last = seedIndex;
  }
  if (last < 0)
    return {
      scripted: undefined,
      actorLoc,
      ...readVisitorFacts(manifest.policies ?? [], resources),
    };
  merged.sort((left, right) => compareUtf16(left.entry.ref, right.entry.ref));
  const state = {
    schemaVersion: SCRIPTED_COGNITION_VERSION,
    source: "scripted",
    entries: merged.map((item) => item.entry),
  };
  try {
    validateScriptedCognition(state);
  } catch (error) {
    if (error instanceof EnvironmentValidationError)
      return refuse(
        "INVALID_COGNITIVE_SEED",
        `manifest.cognitiveSeeds[${last}]#${error.path}`,
        error.message,
      );
    throw error;
  }
  return {
    scripted: {
      state: state as ScriptedCognitionState,
      origins: merged.map((item) => ({ seed: item.seed, entry: item.index })),
    },
    actorLoc,
    ...readVisitorFacts(manifest.policies ?? [], resources),
  };
}

/** Adds the optional behaviour-policy sections to a state built from its entities. */
function withSections(pack: ValidatedWorldPack, state: WorldState, facts: SourceFacts): WorldState {
  if (facts.covers.length) {
    for (const cover of facts.covers)
      if (!canBraceAt(state, cover.objectId, cover.spaceId))
        refuse(
          "INVALID_INITIAL_STATE",
          "manifest.policies",
          cover.objectId + " must lie loose at its covered exit",
        );
    state = createWorldState({ ...state, fastenings: { latches: {}, braces: facts.covers } });
  }
  const policy = pack.behaviorPolicy;
  if (policy === null) return state;
  const epoch = state.simulationTime;
  const extras: Record<string, unknown> = {};
  const elements = initialWorldElements(
    {
      entities: state.entities
        .filter((entity) => !hasCharacter(entity))
        .map(({ objectId, physics }) => ({
          id: objectId,
          protected: facts.protectedThings.has(objectId),
          waterSensitiveLight: facts.waterSensitiveLights.has(objectId),
          ...(physics && { material: physics.material }),
        })),
      facts: pack.facts ?? [],
      ...(policy.amounts && { amounts: policy.amounts }),
      ...(facts.fire && { fire: true }),
    },
    epoch,
    policy.decisionIntervalMs,
    facts.waters,
    facts.ties,
  );
  if (elements) extras.elements = elements;
  if (policy.confrontations !== undefined) {
    extras.confrontations = policy.confrontations.map(({ id, playerId, residentId }) => ({
      id,
      playerId,
      residentId,
      phase: "ready",
    }));
    extras.confrontationMemories = [];
  }
  if (policy.boundaryExchanges !== undefined)
    extras.boundaryExchanges = initialBoundaryExchanges(policy.boundaryExchanges);
  if (policy.plots !== undefined) {
    extras.plots = initialPlots(policy.plots);
    const claims = initialPlotClaims(policy.plots, epoch);
    if (claims.length > 0) extras.claims = claims;
  }
  if (policy.trading !== undefined) extras.trades = initialTrades();
  if (policy.surfaces !== undefined) extras.surfaces = initialSurfaceState(policy.surfaces, epoch);
  if (policy.processes !== undefined)
    extras.processes = initialWorldProcesses(policy.processes, epoch);
  const actors = state.entities.filter((entity) => entity.actor !== undefined);
  if (policy.environment !== undefined)
    extras.environment = deriveEnvironmentState(policy.environment, epoch);
  if (policy.ecology !== undefined)
    extras.ecology = {
      perishables: policy.ecology.perishables.map((holder) => ({
        objectId: holder.objectId,
        arrivedAt:
          (state.entities.find((entity) => entity.objectId === holder.objectId)?.resource
            ?.quantity ?? 0) > 0
            ? epoch
            : null,
      })),
      plants: policy.ecology.plants.map((plant) => ({
        objectId: plant.objectId,
        stage: plantStageIndex(plant, 0n),
        growingMs: 0n,
        wetness: 0,
        wetnessRemainder: 0n,
        integratedAt: epoch,
      })),
      ...(policy.ecology.waterHolders === undefined
        ? {}
        : {
            waterHolders: policy.ecology.waterHolders.map((holder) => ({
              objectId: holder.objectId,
              collectionRemainder: 0n,
              evaporationRemainder: 0n,
              integratedAt: epoch,
            })),
          }),
    };
  if (policy.wellbeing !== undefined)
    extras.wellbeing = {
      entries: actors.map((actor) => {
        const needs = actor.actor!;
        const comfort = deriveComfort(needs).comfort;
        return {
          objectId: actor.objectId,
          health: 10_000,
          healthRemainder: 0n,
          comfort,
          integratedAt: needs.integratedAt,
        };
      }),
    };
  if (policy.lifecycle !== undefined) {
    const needsIds = new Set(actors.map((actor) => actor.objectId as string));
    const seeds = new Map(pack.definitions.actors.map((actor) => [actor.id, actor.lifecycle]));
    const entries = actors.map((actor) => {
      const at = `${facts.actorLoc.get(actor.objectId) ?? "manifest.actors"}#lifecycle`;
      const seed = seeds.get(actor.objectId);
      const kind = lifecycleForKind(policy.lifecycle!, actor.archetypeId);
      if (seed === undefined || seed === null)
        return refuse("INVALID_INITIAL_STATE", at, "a resident needs a lifecycle seed");
      if (
        seed.parentIds.length > 2 ||
        seed.parentIds.some((parent) => parent === actor.objectId || !needsIds.has(parent))
      )
        refuse(
          "INVALID_INITIAL_STATE",
          `${at}.parentIds`,
          "parents must be other declared residents",
        );
      if (seed.bornAt > epoch)
        refuse("INVALID_INITIAL_STATE", `${at}.bornAt`, "bornAt lies after the clock epoch");
      return {
        objectId: actor.objectId,
        householdId: seed.householdId,
        parentIds: [...seed.parentIds],
        generation: seed.generation,
        bornAt: seed.bornAt,
        stageIndex: kind === undefined ? 0 : deriveLifecycleStage(kind, seed.bornAt, epoch),
        conceptions: 0,
        lastBirthAt: null,
        gestation: null,
        death: null,
      };
    });
    extras.lifecycle = {
      households: [...new Set(entries.map((entry) => entry.householdId))].sort(compareUtf16),
      entries,
    };
  }
  if (facts.scripted !== undefined) extras.scriptedCognition = facts.scripted.state;
  const next = createWorldState({ ...state, ...extras } as unknown as WorldState);
  const scripted = scriptedCognitionDisagreement(policy, next);
  if (scripted !== undefined) {
    const match = /entries\[(\d+)\]\.(\w+)$/u.exec(scripted);
    const origin = facts.scripted?.origins[Number(match?.[1])];
    if (match !== null && origin !== undefined)
      refuse(
        "INVALID_COGNITIVE_SEED",
        `manifest.cognitiveSeeds[${origin.seed}]#entries[${origin.entry}].${match[2]}`,
        "scripted entry disagrees with the initial world",
      );
    refuse(
      "INVALID_COGNITIVE_SEED",
      "manifest.cognitiveSeeds",
      "scripted cognition disagrees with the policy",
    );
  }
  const disagreement =
    environmentDisagreement(policy, next) ??
    ecologyDisagreement(policy, next) ??
    worldProcessDisagreement(policy, next) ??
    surfaceDisagreement(policy, next) ??
    boundaryExchangeDisagreement(policy, next) ??
    plotDisagreement(policy, next) ??
    plotOwnerDisagreement(policy, next) ??
    tradeDisagreement(policy, next) ??
    workDisagreement(policy, next) ??
    amountsDisagreement(policy, next) ??
    wellbeingDisagreement(policy, next) ??
    lifecycleDisagreement(policy, next) ??
    confrontationDisagreement(policy, next);
  if (disagreement !== undefined)
    refuse(
      "INVALID_INITIAL_STATE",
      "manifest",
      `initial ${disagreement} disagrees with the policy`,
    );
  return next;
}

const refKey = (ref: DefinitionRef): string => JSON.stringify([ref.id, ref.version]);
const compareRefs = (left: DefinitionRef, right: DefinitionRef): number =>
  compareUtf16(left.id, right.id) || left.version - right.version;

interface WorldIds {
  readonly tenantId: never;
  readonly worldId: never;
  readonly timelineId: never;
  readonly partitionId: never;
}

/** Every identity is a pure function of pack id, version and a role or seed key. */
function identitySource(pack: ValidatedWorldPack, stream: string) {
  return createDeterministicIdSource({
    commandId: `${pack.id}@${pack.version}` as CommandId,
    eventIndex: 0,
    randomStream: stream,
  });
}

function worldIds(pack: ValidatedWorldPack): WorldIds {
  const source = identitySource(pack, "world");
  return {
    tenantId: source.next("TenantId") as never,
    worldId: source.next("WorldId") as never,
    timelineId: source.next("TimelineId") as never,
    partitionId: source.next("PartitionId") as never,
  };
}

function initialState(pack: ValidatedWorldPack, ids: WorldIds, facts: SourceFacts): WorldState {
  const state = entityState(pack, ids);
  for (const id of facts.known.keys())
    if (!isCharacter(state.entities.find(({ objectId }) => objectId === id)))
      refuse("INVALID_INITIAL_STATE", "manifest.policies", `${id} knows how, but is no character`);
  const entities = state.entities.map((entity) => {
    const knowledge = facts.known.get(entity.objectId);
    return knowledge ? { ...entity, ...knowledge } : entity;
  });
  // An unattended clock needs a stored deadline before any command has taken the first step.
  const residentRounds =
    pack.clockPolicy.time !== "play" && facts.firstRounds.size
      ? entities
          .flatMap(({ objectId }) => {
            const interval = facts.firstRounds.get(objectId);
            if (interval === undefined) return [];
            const first = simulationTimeMs(BigInt(interval));
            return [
              {
                actorId: objectId,
                index: 0,
                nextAt: first < state.simulationTime ? state.simulationTime : first,
              },
            ];
          })
          .sort((a, b) => compareUtf16(a.actorId, b.actorId))
      : undefined;
  return withSections(
    pack,
    locateSupports(state, {
      ...state,
      entities,
      ...(facts.commons && { commons: facts.commons }),
      ...(residentRounds && { residentRounds }),
      ...(facts.structure && { structure: facts.structure }),
    }),
    facts,
  );
}

function entityState(pack: ValidatedWorldPack, ids: WorldIds): WorldState {
  const simulationTime = simulationTimeMs(pack.clockPolicy.epoch);
  const frames = pack.spaces.map((space) => space.frame);
  const regions = pack.spaces.flatMap((space) => space.regions);
  const graphs = pack.spaces.flatMap((space) =>
    space.anchorGraph === null ? [] : [space.anchorGraph],
  );
  const base = {
    schemaVersion: 1,
    tenantId: ids.tenantId,
    worldId: ids.worldId,
    timelineId: ids.timelineId,
    partitionId: ids.partitionId,
    revision: 0n,
    simulationTime,
    weather: { rainIntensity: 0 },
    spatialFrames: frames,
    ...(pack.structuralRelationships
      ? { structuralRelationships: pack.structuralRelationships.relationships }
      : {}),
    ...(regions.length > 0 ? { spatialRegions: regions } : {}),
    ...(graphs.length > 0 ? { anchorGraphs: graphs } : {}),
  } as unknown as Omit<WorldState, "entities">;

  const placed = pack.definitions.actors.filter(
    (actor): actor is ActorDefinitionDocument & { placement: ActorPlacement } =>
      actor.placement !== null,
  );
  if (placed.length === 0) return createWorldState({ ...base, entities: [] });

  const registry = createDefinitionRegistry();
  for (const trait of pack.definitions.traits)
    registry.registerTrait(trait as unknown as TraitDefinition);
  for (const archetype of pack.definitions.archetypes)
    registry.registerArchetype(archetype as unknown as ArchetypeDefinition);
  const traitsByKey = new Map(pack.definitions.traits.map((trait) => [refKey(trait), trait]));
  const archetypesByKey = new Map(pack.definitions.archetypes.map((item) => [refKey(item), item]));
  const closure = (roots: readonly DefinitionRef[]): DefinitionRef[] => {
    const seen = new Map<string, DefinitionRef>();
    const visit = (ref: DefinitionRef): void => {
      const key = refKey(ref);
      if (seen.has(key)) return;
      seen.set(key, { id: ref.id, version: ref.version });
      for (const child of traitsByKey.get(key)?.traits ?? []) visit(child);
    };
    roots.forEach(visit);
    return [...seen.values()].sort(compareRefs);
  };

  const components = createInitialComponentRegistry();
  const objects: EffectiveObject[] = placed.map((actor) => {
    const space = pack.spaces.find(
      (item) =>
        item.id === actor.placement.space.id && item.version === actor.placement.space.version,
    );
    if (space === undefined)
      return refuse("INVALID_INITIAL_STATE", "manifest.actors", "actor placement names no space");
    const archetype = archetypesByKey.get(refKey(actor.archetype));
    const pins = closure([...(archetype?.traits ?? []), ...actor.traits]);
    const snapshot = (type: string, state: unknown) => ({ type, version: 1, state });
    return resolveEffectiveObject({
      components,
      definitions: registry,
      definition: {
        id: actor.id,
        worldId: ids.worldId,
        archetype: actor.archetype,
        traits: actor.traits,
        overrides: actor.overrides,
        capabilities: actor.capabilities.map((capability) => ({
          id: `${capability.id}@${capability.version}`,
          capabilityId: capability.id,
          version: capability.version,
        })),
      },
      state: {
        worldId: ids.worldId,
        timelineId: ids.timelineId,
        objectId: actor.id,
        spaceId: space.id,
        components: {
          "clockgrove.identity": snapshot("clockgrove.identity", {
            objectId: actor.id,
            displayName: actor.id,
            aliases: [],
          }),
          "clockgrove.archetype": snapshot("clockgrove.archetype", {
            archetype: { id: actor.archetype.id, version: actor.archetype.version },
            traits: pins,
          }),
          "clockgrove.spatial-transform": snapshot("clockgrove.spatial-transform", {
            spaceId: space.id,
            pose: {
              frameId: space.frame.frameId,
              frameVersion: space.frame.version,
              coordinates: [...actor.placement.coordinates],
            },
          }),
        },
        lifecycleStatus: "active",
        revision: 0n,
      },
      context: {
        tenantId: ids.tenantId,
        worldId: ids.worldId,
        timelineId: ids.timelineId,
        objectId: actor.id,
        simulationTime,
        spatialFrames: frames,
        expectedArchetype: actor.archetype,
        expectedTraits: pins,
      },
    } as never);
  });
  return projectEffectiveObjectsToWorldState(base, objects, components);
}

function initialRandomState(pack: ValidatedWorldPack): NamedRandomState {
  return Object.fromEntries(
    pack.randomStreams.map((stream) => [
      stream.name,
      {
        name: stream.name,
        algorithm: { algorithm: stream.algorithm, version: stream.algorithmVersion },
        state: stream.state.map((word) => BigInt(word)),
        draws: BigInt(stream.draws),
      },
    ]),
  ) as unknown as NamedRandomState;
}

interface Execution {
  readonly world: GenesisBundle["world"];
  readonly genesisCommandId: string;
  readonly seedCommands: GenesisBundle["seedCommands"];
  readonly initial: WorldState;
  readonly state: WorldState;
  readonly events: readonly unknown[];
  readonly decisionTraces: readonly unknown[];
  readonly schedules: readonly unknown[];
  readonly randomState: string;
  readonly projection: string;
}

/**
 * Why `state` cannot start as the places its pack declares; `undefined` when it can. Each place runs
 * apart from the rest from birth on, so each must hold by itself.
 */
export function divisionDisagreement(
  source: unknown,
  pack: ValidatedWorldPack,
  behaviorPack: ReturnType<typeof behaviorPackOf>,
  state: WorldState,
  schedules: readonly unknown[],
): string | undefined {
  const policy = pack.behaviorPolicy;
  if (policy?.places === undefined || behaviorPack === null) return undefined;
  if (policy.places[0]?.spaces[0] !== pack.spaces[0]?.id)
    return "the first place must begin with the pack's first space";
  let parts: ReturnType<typeof splitIntoPlaces>;
  try {
    parts = splitIntoPlaces(
      policy,
      state,
      pack.spaces.map(({ id, frame }) => ({ spaceId: id, frameId: frame.frameId })),
    );
  } catch (error) {
    if (!(error instanceof DomainValidationError)) throw error;
    return error.message;
  }
  const { manifest, resources } = source as {
    manifest: { policies?: { path: string }[] };
    resources: Record<string, Uint8Array>;
  };
  const { latches } = readVisitorFacts(manifest.policies ?? [], resources);
  for (const { declaration, state: part } of parts) {
    // A place reads only its own latches, so what drives its water still stands in it.
    for (const { driver } of part.elements?.waters ?? []) {
      const latch = typeof driver === "object" ? latches.get(driver.fasteningId) : undefined;
      if (latch !== undefined && !part.entities.some(({ objectId }) => objectId === latch))
        return `${latch}, which drives a water of place ${declaration.placeId}, stands in another`;
    }
    const fails = checkWholeWorld(
      part,
      packOfPlace(behaviorPack, part),
      schedulesOfPlace(schedules as Parameters<typeof schedulesOfPlace>[0], part),
    );
    if (fails !== undefined)
      return `place ${declaration.placeId} fails ${fails.check ?? fails.code} at ${fails.path}`;
  }
  return undefined;
}

async function execute(
  pack: ValidatedWorldPack,
  artifact: WorldPackArtifactRef,
  ports: SimulatorPorts,
  source: unknown,
): Promise<Execution> {
  const facts = readSourceFacts(pack, source);
  for (const [index, seed] of pack.seedCommands.entries()) {
    const at = `manifest.seedCommands[${index}]`;
    assertData(seed.payload, `${at}.payload`);
    if ((seed.payload as { schemaVersion?: unknown }).schemaVersion !== seed.version)
      refuse(
        "INVALID_SEED_COMMAND",
        `${at}.payload.schemaVersion`,
        "payload version differs from the seed version",
      );
  }
  const ids = worldIds(pack);
  const genesisCommandId = identitySource(pack, "genesis").next("CommandId") as string;
  const seedIds = pack.seedCommands.map(
    (seed) => identitySource(pack, `seed:${seed.key}`).next("CommandId") as string,
  );

  let initial: WorldState;
  try {
    initial = initialState(pack, ids, facts);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    return refuse(
      "INVALID_INITIAL_STATE",
      "manifest",
      "the initial world state could not be built",
    );
  }

  const policy = pack.behaviorPolicy;
  const behaviorPack = behaviorPackOf(pack, artifact);
  const genesisIds = createDeterministicIdSource({
    commandId: genesisCommandId as CommandId,
    eventIndex: 0,
    randomStream: "genesis",
  });
  let schedules: unknown = [];
  if (behaviorPack !== null) {
    try {
      schedules = createWorldSchedules(initial, behaviorPack, genesisIds);
    } catch {
      return refuse(
        "INVALID_INITIAL_STATE",
        "manifest.policies",
        "initial schedules could not be built",
      );
    }
  }

  const attribution = decodeAttributionEnvelope({
    effectiveActorId: "simulator-genesis",
    causalRootActionId: genesisCommandId,
    authorityDecisionId: "simulator-genesis-authority",
  });
  let state = initial;
  let randomState = initialRandomState(pack);
  const events: unknown[] = [];
  const decisionTraces: unknown[] = [];
  for (const [index, seed] of pack.seedCommands.entries()) {
    const commandId = seedIds[index] as CommandId;
    const command = {
      schemaVersion: 1,
      commandId,
      type: seed.type,
      target: {
        version: 1,
        tenantId: state.tenantId,
        worldId: state.worldId,
        timelineId: state.timelineId,
        kind: "world",
        id: state.worldId,
      },
      expected: { partitionRevision: state.revision },
      issuedAt: pack.clockPolicy.wallEpoch,
      context: decodeExecutionContextRef({
        version: 1,
        correlationId: genesisCommandId,
        requestId: commandId,
      }),
      attribution: {
        effectiveActorId: attribution.effectiveActorId,
        causalRootActionId: attribution.causalRootActionId,
      },
      payload: seed.payload,
    } as unknown as WorldCommand;
    const kernelInput = {
      partition: {
        schemaVersion: 1,
        partitionId: state.partitionId,
        revision: state.revision,
        state,
      },
      input: { kind: "command", command },
      simulationTime: state.simulationTime,
      attribution,
      policies: {
        schemaVersion: 1,
        policyVersions: { routine: policy?.version ?? "" },
        policy,
      },
      pack: {
        schemaVersion: 1,
        packId: pack.id,
        packVersion: pack.version,
        pack: behaviorPack,
      },
      randomState,
      ids: createDeterministicIdSource({ commandId, eventIndex: 0, randomStream: "seed" }),
      schedules,
    } as unknown as WorldKernelInput;
    const outcome = executeWorldKernel(kernelInput);
    if (!outcome.ok)
      return refuse(
        "SEED_COMMAND_REFUSED",
        `manifest.seedCommands[${index}]`,
        `kernel refused ${seed.type}@${seed.version}: ${String(outcome.error.code)} at ${String(outcome.error.path)}`,
      );
    if (!outcome.result.complete)
      return refuse(
        "SEED_COMMAND_REFUSED",
        `manifest.seedCommands[${index}]`,
        `${seed.type}@${seed.version} did not complete in one step`,
      );
    state = outcome.result.state;
    schedules = outcome.result.schedules;
    randomState = outcome.result.updatedRandomState;
    events.push(...outcome.result.events);
    decisionTraces.push(...outcome.result.decisionDrafts);
  }

  // Acts check only their place, so the seeded world, which a born world starts from, passes every
  // state check over the whole of it here. A world with no behaviour policy runs no acts; it passes
  // the checks that read no policy.
  const refused =
    behaviorPack === null
      ? checkWholeWorld(state, { archetypes: pinnedArchetypes(pack) })
      : checkWholeWorld(state, behaviorPack, schedules as readonly unknown[]);
  if (refused !== undefined)
    refuse(
      "INVALID_INITIAL_STATE",
      "manifest",
      `the seeded world fails ${refused.check ?? refused.code} at ${refused.path}`,
    );

  const undivided = divisionDisagreement(
    source,
    pack,
    behaviorPack,
    state,
    schedules as readonly unknown[],
  );
  if (undivided !== undefined) refuse("INVALID_INITIAL_STATE", "manifest.policies", undivided);

  const serializedRandom = serializeNamedRandomState(randomState);
  const projection = await ports.sha256(
    canonicalBytes({
      kind: "clockgrove.seed-projection",
      version: 1,
      state,
      schedules,
      randomState: serializedRandom,
    }),
  );
  return {
    world: {
      tenantId: ids.tenantId,
      worldId: ids.worldId,
      timelineId: ids.timelineId,
      partitionId: ids.partitionId,
    },
    genesisCommandId,
    seedCommands: pack.seedCommands.map((seed, index) => ({
      key: seed.key,
      type: seed.type,
      version: seed.version,
      commandId: seedIds[index] as string,
    })),
    initial,
    state,
    events,
    decisionTraces,
    schedules: schedules as readonly unknown[],
    randomState: serializedRandom,
    projection,
  };
}

/** Actual seed projection hash of a source, ignoring its recorded expected hash. */
export async function previewSeedProjection(
  source: unknown,
  ports: SimulatorPorts,
): Promise<SeedResult<{ readonly actual: string }>> {
  try {
    const { pack, artifact } = await prepare(source, createSimulatorPackPorts(ports));
    checkPolicy(pack);
    const run = await execute(pack, artifact, ports, source);
    return { ok: true, value: Object.freeze({ actual: run.projection }) };
  } catch (error) {
    return toRefusal(error);
  }
}

const seededPacks = new WeakMap<SeedGenesisValue, ValidatedWorldPack>();

/** The validated pack `seedGenesis` seeded `value` from, for a caller that would validate it again. */
export function seededPack(value: SeedGenesisValue): ValidatedWorldPack | undefined {
  return seededPacks.get(value);
}

/** Total: never throws; every refusal is `{ code, path, message }`. */
export async function seedGenesis(
  input: unknown,
  ports: SimulatorPorts,
): Promise<SeedResult<SeedGenesisValue>> {
  try {
    const { artifact: supplied, source } = readInput(input);
    checkEngine(supplied.engineCompatibility);
    const packPorts = createSimulatorPackPorts(ports);
    const { pack, artifact } = await prepare(source, packPorts);
    for (const field of ARTIFACT_FIELDS)
      if (supplied[field] !== artifact[field])
        refuse(
          "ARTIFACT_MISMATCH",
          `artifact.${field}`,
          `${field} differs from the built artifact`,
        );
    checkPolicy(pack);
    const run = await execute(pack, artifact, ports, source);
    if (run.projection !== pack.expectedSeedProjectionHash)
      refuse(
        "SEED_PROJECTION_MISMATCH",
        "manifest.expectedSeedProjectionHash",
        `recorded seed projection hash differs from the seeded projection: expected ${pack.expectedSeedProjectionHash}, actual ${run.projection}`,
      );
    const hash = async (value: unknown) => ports.sha256(canonicalBytes(value));
    const fields = {
      kind: GENESIS_BUNDLE_KIND,
      version: 1,
      simulatorVersion: SIMULATOR_VERSION,
      engineVersion: WORLD_PACK_ENGINE_VERSION,
      artifact: { ...artifact },
      world: run.world,
      clock: pack.clockPolicy,
      cognitiveSeeds: pack.cognitiveSeeds,
      genesisCommandId: run.genesisCommandId,
      seedCommands: run.seedCommands,
      events: run.events,
      decisionTraces: run.decisionTraces,
      schedules: run.schedules,
      counters: {
        seedCommands: run.seedCommands.length,
        events: run.events.length,
        schedules: run.schedules.length,
      },
      state: run.state,
      // State hashes cover the physical state only, without private cognition (issue 483).
      initialStateHash: worldStateFingerprint(run.initial),
      seedProjection: { expected: pack.expectedSeedProjectionHash, actual: run.projection },
      randomState: run.randomState,
      finalStateHash: worldStateFingerprint(run.state),
    };
    // Frozen before it is hashed, so the encoder keeps each part's text for the bundle's bytes below.
    const withoutHash = deepFreeze(fields);
    const bundle = deepFreeze({
      ...withoutHash,
      bundleHash: await hash(withoutHash),
    }) as unknown as GenesisBundle;
    const value = Object.freeze({ bundle, bytes: canonicalBytes(bundle) });
    seededPacks.set(value, pack);
    return { ok: true, value };
  } catch (error) {
    return toRefusal(error);
  }
}
