import {
  CONSOLIDATION_POLICY_TYPE,
  ConsolidationPolicyError,
  ContractDecodeError,
  DEED_POLICY_TYPE,
  DISCLOSURE_POLICY_TYPE,
  decodeConsolidationPolicy,
  decodeDeedPolicy,
  decodeDisclosurePolicy,
  decodeExternalObservationPolicy,
  decodeGuessRules,
  decodeOpaqueId,
  EXTERNAL_OBSERVATION_POLICY_TYPE,
  GUESS_PARTS,
  MAX_DOCUMENT_OCTETS,
  type SimTimeMs,
} from "@clockgrove/contracts";
import {
  type ArchetypeDefinition,
  amountKind,
  CompositionError,
  createDefinitionRegistry,
  createInitialComponentRegistry,
  decodeStructuralRelationshipCatalog,
  decodeSuccessorPolicy,
  FIXED_ACT_LENGTHS,
  GAME_ACT_ALIASES,
  isBuiltInKind,
  ordinaryWorkKind,
  ownershipDisagreement,
  regionContains,
  resolveEffectiveObject,
  resourceSchema,
  STRUCTURAL_RELATIONSHIPS_TYPE,
  type StructuralRelationshipCatalog,
  SUCCESSOR_POLICY_TYPE,
  stancesDisagreement,
  type TraitDefinition,
  type WorldBehaviorPolicy,
  withResourcePerception,
} from "@clockgrove/domain";
import { ECOLOGY_ENVELOPE_POLICY_TYPE, parseEcologyEnvelopePolicy } from "../ecology-envelopes.js";
import { type ElementClassRecord, parseElementClasses } from "../elements.js";
import {
  checkGroup,
  fail,
  forEachEntry,
  isFaulty,
  markFaulty,
  PolicyConflicts,
  type Report,
  readAll,
  readTogether,
  unreadIn,
  WorldPackError,
} from "../errors.js";
import {
  collectFactSubjects,
  type FactSubject,
  type PlainFactRecord,
  parseFacts,
} from "../facts.js";
import { characterEntityMovable, movableCharacterMessage } from "../game/subjects/characters.js";
import { resolveWorldPackLimits } from "../limits.js";
import { decodeResource } from "../manifest/encoding.js";
import {
  ACTOR_COMMAND_POLICY_TYPE,
  type ActorDefinitionDocument,
  type ActorLifecycleSeed,
  type ActorPlacement,
  AI_DISCLOSURE_POLICY_TYPE,
  type AssetEntry,
  BEHAVIOR_POLICY_TYPE,
  BELIEF_POLICY_TYPE,
  type CapabilityDefinition,
  CLOCK_POLICY_TYPE,
  type ClockPolicy,
  type ClockTime,
  CRISIS_REFERRAL_POLICY_TYPE,
  type CueBinding,
  MATERIALITY_POLICY_TYPE,
  type MaterialClassRecord,
  NAMED_RANDOM_ALGORITHM,
  PERCEPTION_POLICY_TYPE,
  type RandomStreamEntry,
  RELATIONSHIP_POLICY_TYPE,
  type ResolvedDependency,
  type ResourceEntry,
  type TraitDefinitionDocument,
  type ValidatedWorldPack,
  WORLD_PACK_ENGINE_VERSION,
  WORLD_PACK_SCHEMA_VERSION,
  type WorldPackArtifactRef,
  type WorldPackPorts,
} from "../manifest/types.js";
import {
  applyMaterialClasses,
  applyMaterialOverrides,
  freeTextMaterials,
  parseMaterialClasses,
} from "../materials.js";
import { checkMediaFiles, type PackMedia, withholdMedia, withholds } from "../media-files.js";
import { checkMigrationChains, parseMigration } from "../migrations.js";
import { readVisitorPolicy, VISITOR_POLICY_TYPE, type VisitorPolicy } from "../visitor-policy.js";
import { parseWorldGenerator, WORLD_GENERATOR_TYPE } from "../world-generator.js";
import {
  catalogOf,
  checkPlaceHierarchy,
  commandKey,
  deepFreeze,
  parseBehaviorPolicy,
  parseCapabilities,
  parseRule,
  parseSeedCommands,
  parseSpace,
} from "./collections.js";
import { checkGameNeeds } from "./game-needs.js";
import { checkLivingRoles, type RoleActor } from "./living-roles.js";
import {
  array,
  compareText,
  exact,
  hash,
  identity,
  inRange,
  isRecord,
  nonNegativeInteger,
  positiveVersion,
  type Rec,
  range,
  resourcePath,
  semver,
  text,
} from "./shape.js";
import { VisitorNames } from "./visitor-names.js";

const MAX_SIM_TIME = (1n << 63n) - 1n;
const WALL_EPOCH =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/u;

const MANIFEST_FIELDS = [
  "schemaVersion",
  "id",
  "version",
  "engineCompatibility",
  "dependencies",
  "components",
  "archetypes",
  "traits",
  "spaces",
  "actors",
  "rules",
  "capabilities",
  "policies",
  "cognitiveSeeds",
  "randomStreams",
  "assets",
  "seedCommands",
  "migrations",
  "expectedSeedProjectionHash",
];
const ARTIFACT_FIELDS = [
  "packId",
  "version",
  "contentHash",
  "engineCompatibility",
  "resourceManifestHash",
  "assetManifestHash",
  "migrationSetHash",
  "buildToolVersion",
];

interface Located<T> {
  readonly entry: T;
  readonly loc: string;
}
type Ref = { id: string; version: number };

const MENDED = "mended";
/** Every path a check that stops at its first unknown reference names: each is mended in a copy. */
function everyUnknown<T extends object>(
  policy: T | undefined,
  first: (policy: T) => string | undefined,
): string[] {
  if (!policy) return [];
  const copy = structuredClone(policy);
  const paths: string[] = [];
  for (let path = first(copy); path !== undefined; path = first(copy)) {
    paths.push(path);
    const keys = path.match(/[^.[\]]+/gu)!;
    const last = keys.pop()!;
    const parent = keys.reduce((value, key) => value[key] as Rec, copy as Rec);
    // A household is looked up in the policy itself, so its owner stops being one instead.
    parent[last === "householdId" ? "kind" : last] = MENDED;
  }
  return paths;
}

/** Domain refusals keep their code and path, relocated under the owning manifest entry. */
function relocate<T>(loc: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof CompositionError)
      return fail(error.code, loc === "" ? error.path : `${loc}#${error.path}`, error.message);
    throw error;
  }
}

function artifactRef(value: unknown, path: string): WorldPackArtifactRef {
  const record = exact(value, ARTIFACT_FIELDS, [], path);
  semver(record.version, `${path}.version`);
  return {
    packId: identity(record.packId, `${path}.packId`),
    version: record.version as string,
    contentHash: hash(record.contentHash, `${path}.contentHash`),
    engineCompatibility: text(record.engineCompatibility, `${path}.engineCompatibility`),
    resourceManifestHash: hash(record.resourceManifestHash, `${path}.resourceManifestHash`),
    assetManifestHash: hash(record.assetManifestHash, `${path}.assetManifestHash`),
    migrationSetHash: hash(record.migrationSetHash, `${path}.migrationSetHash`),
    buildToolVersion: text(record.buildToolVersion, `${path}.buildToolVersion`),
  };
}

function checkVisitorReferences(
  report: PolicyConflicts["report"],
  descriptions: readonly { readonly id: string }[],
  entries: readonly Located<ResourceEntry>[],
  path: string,
): void {
  const versions = new Map<string, number>();
  for (const { entry } of entries) versions.set(entry.id, (versions.get(entry.id) ?? 0) + 1);
  forEachEntry(descriptions, ({ id }, i) => {
    if (versions.get(id) !== 1)
      report(
        "INVALID_POLICY",
        `${path}[${i}].id`,
        "expected exactly one matching manifest resource",
      );
  });
}

function parseRefs(
  manifest: Rec,
  field: string,
  paths: Set<string>,
  report: Report,
): Located<ResourceEntry>[] {
  const identities = new Set<string>();
  const entries = array(manifest[field], `manifest.${field}`);
  return readAll(report, entries, (raw, index) => {
    const loc = `manifest.${field}[${index}]`;
    const entry = readTogether<ResourceEntry>((attempt, report) => {
      const record = exact(raw, ["id", "version", "path", "sha256"], [], loc, undefined, report);
      return {
        id: attempt(() => identity(record.id, `${loc}.id`)),
        version: attempt(() => positiveVersion(record.version, `${loc}.version`)),
        path: attempt(() => resourcePath(record.path, `${loc}.path`)),
        sha256: attempt(() => hash(record.sha256, `${loc}.sha256`)),
      };
    });
    const { path } = entry;
    const key = `${entry.id}@${entry.version}`;
    const again = identities.has(key);
    // The first of two stands, so that nothing which names it is blamed as well.
    if (again) report("DUPLICATE_IDENTITY", loc, "duplicate identity and version");
    else if (paths.has(path)) fail("DUPLICATE_IDENTITY", `${loc}.path`, "resource path used twice");
    identities.add(key);
    paths.add(path);
    return again ? [] : [{ entry, loc }];
  }).flat();
}

/** An asset is named by its identity alone; the client owns everything else about it. */
function parseAssets(manifest: Rec, report: Report): AssetEntry[] {
  const ids = new Set<string>();
  return readAll(report, array(manifest.assets, "manifest.assets"), (raw, index) => {
    const loc = `manifest.assets[${index}]`;
    const id = identity(exact(raw, ["id"], [], loc).id, `${loc}.id`);
    if (ids.has(id)) report("DUPLICATE_IDENTITY", loc, "duplicate asset identity");
    ids.add(id);
    return { id };
  });
}

const cueKinds: readonly CueBinding["cue"][] = [
  "footstep",
  "splash",
  "particle",
  "sound",
  "emote",
  "hover_hint",
  "animation_transition",
];

function parseCueBindings(
  manifest: Rec,
  assets: readonly AssetEntry[] | undefined,
  report: Report,
): CueBinding[] {
  if (!Object.hasOwn(manifest, "cueBindings")) return [];
  const ids = assets && new Set(assets.map((asset) => asset.id));
  const seen = new Set<string>();
  return readAll(report, array(manifest.cueBindings, "manifest.cueBindings"), (raw, index) =>
    readTogether<CueBinding>((attempt, tell) => {
      const loc = `manifest.cueBindings[${index}]`;
      const entry = exact(raw, ["cue"], ["effect", "sound"], loc, undefined, tell);
      const cue = cueKinds.find((kind) => entry.cue === kind);
      if (!cue) tell("UNKNOWN_CUE", `${loc}.cue`, "unknown scene cue kind");
      else if (seen.has(cue)) report("DUPLICATE_IDENTITY", loc, "duplicate cue binding");
      else seen.add(cue);
      const binding: { effect?: string; sound?: string } = {};
      for (const field of ["effect", "sound"] as const) {
        if (!Object.hasOwn(entry, field)) continue;
        const path = `${loc}.${field}`;
        const id = attempt(() => identity(entry[field], path));
        if (!id) continue;
        if (ids && !ids.has(id)) tell("UNKNOWN_ASSET", path, "asset is not declared");
        binding[field] = id;
      }
      if (!Object.hasOwn(entry, "effect") && !Object.hasOwn(entry, "sound"))
        tell("MISSING_FIELD", loc, "expected effect or sound");
      return { cue, ...binding };
    }),
  ).sort((left, right) => compareText(left.cue, right.cue));
}

function parseRandomStreams(manifest: Rec, report: Report): RandomStreamEntry[] {
  const raw = array(manifest.randomStreams, "manifest.randomStreams");
  if (raw.length === 0)
    fail("MISSING_RANDOM_STREAM", "manifest.randomStreams", "explicit named streams required");
  const names = new Set<string>();
  const streams = readAll(report, raw, (item, index) =>
    readTogether<RandomStreamEntry>((attempt, tell) => {
      const loc = `manifest.randomStreams[${index}]`;
      const record = exact(
        item,
        ["name", "algorithm", "algorithmVersion", "seed", "state", "draws"],
        [],
        loc,
        undefined,
        tell,
      );
      const name = attempt(() => text(record.name, `${loc}.name`));
      if (name !== undefined && names.has(name))
        report("DUPLICATE_IDENTITY", `${loc}.name`, "duplicate stream name");
      if (name !== undefined) names.add(name);
      if (record.algorithm !== NAMED_RANDOM_ALGORITHM)
        tell("UNSUPPORTED_RANDOM_ALGORITHM", `${loc}.algorithm`, "unsupported algorithm");
      if (record.algorithmVersion !== 1)
        tell("UNSUPPORTED_RANDOM_ALGORITHM", `${loc}.algorithmVersion`, "unsupported version");
      const invalid = "INVALID_RANDOM_STREAM";
      const seed = attempt(() => text(record.seed, `${loc}.seed`, invalid));
      const state = attempt(() => {
        const at = `${loc}.state`;
        const state = array(record.state, at);
        const words = state.filter(
          (word): word is number =>
            typeof word === "number" &&
            Number.isInteger(word) &&
            word >= -2147483648 &&
            word <= 2147483647,
        );
        if (state.length !== 4 || words.length !== 4 || words.every((word) => word === 0))
          fail(invalid, at, "expected four int32 words, not all zero");
        return words;
      });
      const draws = attempt(() => nonNegativeInteger(record.draws, `${loc}.draws`, invalid));
      return {
        name,
        algorithm: NAMED_RANDOM_ALGORITHM,
        algorithmVersion: 1 as const,
        seed,
        state,
        draws,
      };
    }),
  );
  return streams.sort((left, right) => compareText(left.name, right.name));
}

/** Validation only: the policy is not part of the validated pack, so build hashes do not change. */
function checkActorCommandPolicy(
  value: unknown,
  capabilities: readonly CapabilityDefinition[],
  actorIds: ReadonlySet<string>,
  loc: string,
  report: Report,
): void {
  const record = exact(
    value,
    ["type", "schemaVersion", "callsPerTurn", "commands"],
    ["actorId"],
    loc,
    "INVALID_POLICY",
    report,
  );
  const bad = (field: string, message: string) =>
    report("INVALID_POLICY", `${loc}.${field}`, message);
  if (record.schemaVersion !== 1) bad("schemaVersion", "expected schema version 1");
  const actorId = record.actorId;
  if (actorId !== undefined && (typeof actorId !== "string" || !actorIds.has(actorId)))
    bad("actorId", "expected an actor declared by the pack");
  const calls = record.callsPerTurn;
  // A turn carries one command, so 1 is the only budget the runtime can honour today.
  if (calls !== 1) bad("callsPerTurn", "expected 1: a turn carries one command");
  if (!Array.isArray(record.commands)) return bad("commands", "expected a list of command types");
  const declared = new Set(capabilities.flatMap((item) => item.commands.map((c) => c.type)));
  const seen = new Set<string>();
  record.commands.forEach((command: unknown, index) => {
    const at = `commands[${index}]`;
    if (typeof command !== "string") return bad(at, "expected a command type string");
    if (seen.has(command)) return bad(at, "duplicate command type");
    seen.add(command);
    if (!declared.has(command))
      bad(at, "command type is not declared by any capability of the pack");
  });
}

/** Validation only, like the actor command policy: build hashes do not change. */
function checkCrisisReferralPolicy(value: unknown, loc: string): void {
  const record = exact(
    value,
    ["type", "version", "text", "resource", "steering"],
    [],
    loc,
    "INVALID_POLICY",
  );
  for (const field of ["version", "text", "resource", "steering"])
    text(record[field], `${loc}.${field}`, "INVALID_POLICY");
  // The turn stores the referral item it raises within the conversation store's bounds
  // (db/schema/10_conversations.sql): a version of at most 256 bytes, and an item of at most
  // 8 KiB as PostgreSQL renders it (JSON with a space after each of its four `:` and three `,`).
  const bytes = (value: string) => new TextEncoder().encode(value).length;
  for (const field of ["version", "text", "resource"])
    if ((record[field] as string).includes("\0") || /\p{Cs}/u.test(record[field] as string))
      fail("INVALID_POLICY", `${loc}.${field}`, "jsonb holds no NUL or unpaired surrogate");
  if (bytes(record.version as string) > CRISIS_REFERRAL_MAX_VERSION_BYTES)
    fail("INVALID_POLICY", `${loc}.version`, "at most 256 bytes");
  const item = {
    type: "crisis_referral",
    protocol: record.version,
    text: record.text,
    resource: record.resource,
  };
  if (bytes(JSON.stringify(item)) + 7 > CRISIS_REFERRAL_MAX_ITEM_BYTES)
    fail("INVALID_POLICY", loc, "the referral item exceeds 8 KiB");
}
const CRISIS_REFERRAL_MAX_VERSION_BYTES = 256;
const CRISIS_REFERRAL_MAX_ITEM_BYTES = 8192;

/** Validation only, like the crisis referral policy: build hashes do not change. */
function checkAiDisclosurePolicy(value: unknown, loc: string): void {
  const record = exact(
    value,
    ["type", "version", "text", "minorsWarning"],
    [],
    loc,
    "INVALID_POLICY",
  );
  const bytes = (value: string) => new TextEncoder().encode(value).length;
  for (const field of ["version", "text", "minorsWarning"]) {
    text(record[field], `${loc}.${field}`, "INVALID_POLICY");
    if ((record[field] as string).includes("\0") || /\p{Cs}/u.test(record[field] as string))
      fail("INVALID_POLICY", `${loc}.${field}`, "jsonb holds no NUL or unpaired surrogate");
  }
  if (bytes(record.version as string) > CRISIS_REFERRAL_MAX_VERSION_BYTES)
    fail("INVALID_POLICY", `${loc}.version`, "at most 256 bytes");
  if (bytes(JSON.stringify(record)) > CRISIS_REFERRAL_MAX_ITEM_BYTES)
    fail("INVALID_POLICY", loc, "the AI disclosure policy exceeds 8 KiB");
}

const PERCEPTION_MODALITIES = [
  "sight",
  "sound",
  "smell",
  "touch",
  "social",
  "system",
  "interpreted",
];
const PERCEPTION_OBSERVER_LISTS = ["occlusions", "attention", "access", "subscribers"];

/** Validation only: structural. The kernel audience resolver validates the deep policy at use. */
function checkPerceptionPolicy(
  value: unknown,
  actorIds: ReadonlySet<string>,
  loc: string,
  report: Report,
): void {
  const record = exact(
    value,
    ["type", "schemaVersion", "actors", "modality", "modalities", "policy"],
    ["knownSounds", "resourceModalities"],
    loc,
    "INVALID_POLICY",
    report,
  );
  const bad = (field: string, message: string) =>
    report("INVALID_POLICY", `${loc}.${field}`, message);
  const isModality = (item: unknown) =>
    typeof item === "string" && PERCEPTION_MODALITIES.includes(item);
  if (record.schemaVersion !== 1) bad("schemaVersion", "expected schema version 1");
  const listed: unknown[] | undefined = Array.isArray(record.actors) ? record.actors : undefined;
  if (!listed?.length) bad("actors", "expected a non-empty list of actor ids");
  const seen = new Set<unknown>();
  listed?.forEach((actor, index) => {
    const at = `actors[${index}]`;
    if (typeof actor !== "string" || !actorIds.has(actor))
      bad(at, "expected an actor declared by the pack");
    if (seen.has(actor)) bad(at, "duplicate actor id");
    seen.add(actor);
  });
  if (Object.hasOwn(record, "knownSounds")) {
    const known = record.knownSounds;
    if (!isRecord(known)) bad("knownSounds", "expected an object of actor id to actor ids");
    for (const [actor, sounds] of Object.entries(isRecord(known) ? known : {})) {
      const at = `knownSounds[${JSON.stringify(actor)}]`;
      if (listed && !seen.has(actor)) bad(at, "expected one of the policy's actors");
      if (
        !Array.isArray(sounds) ||
        !sounds.every((id) => typeof id === "string" && actorIds.has(id)) ||
        new Set(sounds).size !== sounds.length
      )
        bad(at, "expected a list of unique actors declared by the pack");
    }
  }
  if (Object.hasOwn(record, "resourceModalities")) {
    const list = record.resourceModalities;
    if (
      !Array.isArray(list) ||
      !list.length ||
      !list.every(isModality) ||
      new Set(list).size !== list.length
    )
      bad("resourceModalities", "expected a nonempty list of unique perception modalities");
  }
  if (!isModality(record.modality))
    bad("modality", `expected one of ${PERCEPTION_MODALITIES.join(", ")}`);
  if (!isRecord(record.modalities))
    bad("modalities", "expected an object of event type to modality");
  for (const [type, modality] of Object.entries(
    isRecord(record.modalities) ? record.modalities : {},
  ))
    if (!isModality(modality))
      bad(
        `modalities[${JSON.stringify(type)}]`,
        `expected one of ${PERCEPTION_MODALITIES.join(", ")}`,
      );
  const policy = record.policy;
  if (!isRecord(policy)) return bad("policy", "expected an audience resolver policy");
  if (policy.version !== 3) bad("policy.version", "expected audience resolver policy version 3");
  for (const field of PERCEPTION_OBSERVER_LISTS) {
    const list = policy[field];
    if (!Array.isArray(list)) {
      bad(`policy.${field}`, "expected a list");
      continue;
    }
    list.forEach((item: unknown, index) => {
      const observer = isRecord(item) ? item.observerId : undefined;
      if (typeof observer !== "string" || !actorIds.has(observer))
        bad(`policy.${field}[${index}].observerId`, "expected an actor declared by the pack");
    });
  }
}

function checkOptOutActors(
  value: unknown,
  actorIds: ReadonlySet<string>,
  bad: (field: string, message: string) => never,
): void {
  if (!Array.isArray(value)) bad("optOutActors", "expected a list of actor ids");
  (value as unknown[]).forEach((actor, index, all) => {
    const at = `optOutActors[${index}]`;
    if (typeof actor !== "string" || !actorIds.has(actor))
      bad(at, "expected an actor declared by the pack");
    const previous = all[index - 1];
    if (index > 0 && !((previous as string) < (actor as string)))
      bad(at, "expected unique actor ids in sorted order");
  });
}

const BELIEF_POLICY_BASIS_POINTS = [
  "initialConfidence",
  "testimonyConfidence",
  "reinforcement",
  "weakening",
  "contradictedBelow",
  "episodeMemoryValue",
  "assumedFreshness",
];

/** Everyone and everything a rule names must be the pack's. */
function checkGuesses(value: unknown, actorIds: ReadonlySet<string>, loc: string): void {
  try {
    decodeGuessRules(value, loc).forEach((rule, index) => {
      const known = (id: unknown, path: string) => {
        if (typeof id === "string" && !actorIds.has(id))
          fail("INVALID_POLICY", `${loc}[${index}].${path}`, "unknown object");
      };
      rule.actorIds.forEach((id, at) => {
        known(id, `actorIds[${at}]`);
      });
      for (const part of GUESS_PARTS)
        rule.when.forEach((premise, at) => {
          known(premise[part], `when[${at}].${part}`);
        });
      known(rule.conclude.subjectId, "conclude.subjectId");
      known(rule.conclude.placeId, "conclude.placeId");
    });
  } catch (error) {
    if (!(error instanceof ContractDecodeError)) throw error;
    fail("INVALID_POLICY", error.path, error.message);
  }
}

/** Validation only: structural. The kernel's `decodeBeliefPolicy` decodes it at use. */
function checkBeliefPolicy(value: unknown, actorIds: ReadonlySet<string>, loc: string): void {
  const record = exact(
    value,
    [
      "type",
      "schemaVersion",
      "learning",
      "optOutActors",
      "bindingLifetime",
      ...BELIEF_POLICY_BASIS_POINTS,
    ],
    ["policyShadowSampleBp", "guesses"],
    loc,
    "INVALID_POLICY",
  );
  const bad = (field: string, message: string) =>
    fail("INVALID_POLICY", `${loc}.${field}`, message);
  if (record.guesses !== undefined) checkGuesses(record.guesses, actorIds, `${loc}.guesses`);
  if (record.schemaVersion !== 1) bad("schemaVersion", "expected schema version 1");
  if (record.learning !== "on" && record.learning !== "off")
    bad("learning", 'expected "on" or "off"');
  if (!Number.isSafeInteger(record.bindingLifetime) || (record.bindingLifetime as number) <= 0)
    bad("bindingLifetime", "expected positive safe simulation milliseconds");
  if (
    record.policyShadowSampleBp !== undefined &&
    (!Number.isInteger(record.policyShadowSampleBp) ||
      (record.policyShadowSampleBp as number) < 0 ||
      (record.policyShadowSampleBp as number) > 10000)
  )
    bad("policyShadowSampleBp", "expected integer basis points from 0 to 10000");
  checkOptOutActors(record.optOutActors, actorIds, bad);
  for (const field of BELIEF_POLICY_BASIS_POINTS) {
    const points = record[field];
    if (!Number.isInteger(points) || (points as number) < 0 || (points as number) > 10000)
      bad(field, "expected integer basis points from 0 to 10000");
  }
}

function checkConsolidationPolicy(
  value: unknown,
  version: string,
  actorIds: ReadonlySet<string>,
  loc: string,
): void {
  try {
    const policy = decodeConsolidationPolicy(value, version);
    checkOptOutActors(policy.optOutActors, actorIds, (field, message) =>
      fail("INVALID_POLICY", `${loc}.${field}`, message),
    );
  } catch (error) {
    if (!(error instanceof ConsolidationPolicyError)) throw error;
    const path = error.path === "policy" ? loc : `${loc}.${error.path.slice("policy.".length)}`;
    fail("INVALID_POLICY", path, error.message);
  }
}

function checkDisclosurePolicy(value: unknown, actorIds: ReadonlySet<string>, loc: string): void {
  try {
    const policy = decodeDisclosurePolicy(value, loc);
    policy.actors.forEach(({ actorId, withhold }, index) => {
      const actorPath = `${loc}.actors[${index}]`;
      if (!actorIds.has(actorId)) fail("INVALID_POLICY", `${actorPath}.actorId`, "unknown actor");
      withhold.forEach(({ about }, rule) => {
        about?.forEach((objectId, object) => {
          if (!actorIds.has(objectId))
            fail(
              "INVALID_POLICY",
              `${actorPath}.withhold[${rule}].about[${object}]`,
              "unknown object",
            );
        });
      });
    });
  } catch (error) {
    if (!(error instanceof ContractDecodeError)) throw error;
    fail("INVALID_POLICY", error.path, error.message);
  }
}

function checkDeedPolicy(value: unknown, loc: string): void {
  try {
    decodeDeedPolicy(value, loc);
  } catch (error) {
    if (!(error instanceof ContractDecodeError)) throw error;
    fail("INVALID_POLICY", error.path, error.message);
  }
}

const RELATIONSHIP_TYPES = ["trust", "affection", "familiarity", "fear"];
const RELATIONSHIP_EVIDENCE = ["presence", "harm"];

/** Validation only: structural. The kernel's `decodeRelationshipPolicy` decodes it at use. */
function checkRelationshipPolicy(value: unknown, actorIds: ReadonlySet<string>, loc: string): void {
  const record = exact(
    value,
    [
      "type",
      "schemaVersion",
      "relationships",
      "optOutActors",
      "decayIntervalMs",
      "types",
      "evidence",
    ],
    ["strangerTrust"],
    loc,
    "INVALID_POLICY",
  );
  const bad = (field: string, message: string) =>
    fail("INVALID_POLICY", `${loc}.${field}`, message);
  const integerIn = (field: string, number: unknown, min: number, max: number) => {
    if (!Number.isInteger(number) || (number as number) < min || (number as number) > max)
      bad(field, `expected an integer from ${min} to ${max}`);
  };
  if (record.schemaVersion !== 1) bad("schemaVersion", "expected schema version 1");
  if (record.relationships !== "on" && record.relationships !== "off")
    bad("relationships", 'expected "on" or "off"');
  checkOptOutActors(record.optOutActors, actorIds, bad);
  if (record.strangerTrust !== undefined)
    integerIn("strangerTrust", record.strangerTrust, 0, 10000);
  const interval = record.decayIntervalMs;
  if (!Number.isSafeInteger(interval) || (interval as number) <= 0)
    bad("decayIntervalMs", "expected a positive safe integer of simulation milliseconds");
  const types = exact(record.types, RELATIONSHIP_TYPES, [], `${loc}.types`, "INVALID_POLICY");
  for (const type of RELATIONSHIP_TYPES) {
    const entry = exact(
      types[type],
      ["cap", "decay"],
      [],
      `${loc}.types.${type}`,
      "INVALID_POLICY",
    );
    integerIn(`types.${type}.cap`, entry.cap, 0, 10000);
    integerIn(`types.${type}.decay`, entry.decay, 0, 10000);
  }
  const evidence = exact(
    record.evidence,
    RELATIONSHIP_EVIDENCE,
    [],
    `${loc}.evidence`,
    "INVALID_POLICY",
  );
  for (const kind of RELATIONSHIP_EVIDENCE) {
    const deltas = exact(
      evidence[kind],
      RELATIONSHIP_TYPES,
      [],
      `${loc}.evidence.${kind}`,
      "INVALID_POLICY",
    );
    for (const type of RELATIONSHIP_TYPES)
      integerIn(`evidence.${kind}.${type}`, deltas[type], -10000, 10000);
  }
}

function parseOpeningRun(manifest: Rec, epoch: bigint) {
  if (!Object.hasOwn(manifest, "openingRun")) return undefined;
  const path = "manifest.openingRun";
  const { durationMs, alternatives } = exact(
    manifest.openingRun,
    ["durationMs"],
    ["alternatives"],
    path,
  );
  if (typeof durationMs !== "bigint" || durationMs <= 0n || durationMs > MAX_SIM_TIME - epoch)
    return fail(
      "INVALID_CLOCK_POLICY",
      `${path}.durationMs`,
      "expected a positive bigint duration within remaining simulation time",
    );
  if (!Object.hasOwn(manifest.openingRun as Rec, "alternatives")) return { durationMs };
  const choices = array(alternatives, path + ".alternatives");
  // Bound both the number of live advances and the size multiplier on the private record.
  if (choices.length > 8)
    fail("INVALID_RULE", path + ".alternatives", "expected at most eight alternatives");
  const ids = new Set<string>();
  return {
    durationMs,
    alternatives: choices.map((choice, i) => {
      const loc = path + ".alternatives[" + i + "]";
      const raw = exact(choice, ["id", "skipRule", "occurrence"], [], loc);
      const id = identity(raw.id, loc + ".id");
      if (ids.has(id)) fail("INVALID_RULE", loc + ".id", "duplicate alternative");
      ids.add(id);
      const skipRule = identity(raw.skipRule, loc + ".skipRule");
      const occurrence = raw.occurrence;
      if (typeof occurrence !== "number" || !Number.isSafeInteger(occurrence) || occurrence < 1)
        return fail("INVALID_RULE", loc + ".occurrence", "expected a positive occurrence number");
      return { id, skipRule, occurrence };
    }),
  };
}

function parseClockPolicy(value: unknown, loc: string): ClockPolicy {
  const record = exact(
    value,
    [
      "type",
      "epoch",
      "wallEpoch",
      "simulationMillisecondsPerWallMillisecond",
      "decisionIntervalMs",
    ],
    ["time"],
    loc,
    "MALFORMED_RESOURCE",
  );
  const bad = (field: string, message: string) =>
    fail("INVALID_CLOCK_POLICY", `${loc}.${field}`, message);
  const epoch = record.epoch;
  if (typeof epoch !== "bigint" || epoch < 0n || epoch > MAX_SIM_TIME)
    bad("epoch", "expected a nonnegative bigint simulation epoch");
  if (typeof record.wallEpoch !== "string" || !WALL_EPOCH.test(record.wallEpoch))
    bad("wallEpoch", "expected a UTC millisecond timestamp");
  const ratio = record.simulationMillisecondsPerWallMillisecond;
  if (typeof ratio !== "number" || !Number.isSafeInteger(ratio) || ratio < 1 || ratio > 1_000_000)
    bad("simulationMillisecondsPerWallMillisecond", "expected an integer ratio from 1 to 1000000");
  const interval = record.decisionIntervalMs;
  if (typeof interval !== "bigint" || interval < 1n || interval > MAX_SIM_TIME)
    bad("decisionIntervalMs", "expected a positive bigint interval");
  const time = record.time;
  if (time !== undefined && time !== "own" && time !== "play" && time !== "either")
    bad("time", 'expected "own", "play" or "either"');
  return {
    ...(time === undefined ? {} : { time: time as ClockTime }),
    epoch: epoch as bigint,
    wallEpoch: record.wallEpoch as string,
    simulationMillisecondsPerWallMillisecond: ratio as number,
    decisionIntervalMs: interval as bigint,
  };
}

/** Resource-content arrays: any other shape is a malformed resource, never a thrown TypeError. */
function resourceList(value: unknown, loc: string): unknown[] {
  if (!Array.isArray(value)) return fail("MALFORMED_RESOURCE", loc, "expected an array");
  return value;
}

function refs(value: unknown, loc: string): Ref[] {
  return resourceList(value, loc).map((item, index) => {
    const record = exact(item, ["id", "version"], [], `${loc}[${index}]`, "MALFORMED_RESOURCE");
    return {
      id: text(record.id, `${loc}[${index}].id`, "MALFORMED_RESOURCE"),
      version: positiveVersion(record.version, `${loc}[${index}].version`),
    };
  });
}

function resourceIdentity(record: Rec, entry: ResourceEntry, loc: string): void {
  // Actor documents carry no version of their own: the manifest entry pins it.
  if (record.id !== entry.id || ("version" in record && record.version !== entry.version))
    fail("RESOURCE_IDENTITY_MISMATCH", `${loc}`, "resource id/version differ from the manifest");
}

function definition(decoded: unknown, entry: ResourceEntry, loc: string, archetype: boolean) {
  const record = exact(
    decoded,
    ["id", "version", "traits", "components"],
    archetype ? ["conflictResolutions"] : [],
    loc,
    "MALFORMED_RESOURCE",
  );
  resourceIdentity(record, entry, loc);
  const traits = refs(record.traits, `${loc}.traits`);
  if (!isRecord(record.components))
    fail("MALFORMED_RESOURCE", `${loc}.components`, "expected a component map");
  return { record, traits, components: record.components };
}

function closure(roots: readonly Ref[], traits: Map<string, readonly Ref[]>): Ref[] {
  const seen = new Map<string, Ref>();
  const pending = [...roots];
  for (let ref = pending.pop(); ref !== undefined; ref = pending.pop()) {
    const key = JSON.stringify([ref.id, ref.version]);
    if (seen.has(key)) continue;
    seen.set(key, ref);
    pending.push(...(traits.get(key) ?? []));
  }
  return [...seen.values()].sort(
    (left, right) => compareText(left.id, right.id) || left.version - right.version,
  );
}

const byIdentity = (
  left: { id: string; version: number },
  right: { id: string; version: number },
) => compareText(left.id, right.id) || left.version - right.version;

/** A detached copy of a decoded trait or archetype document. */
function documentOf(record: Rec, entry: ResourceEntry): TraitDefinitionDocument {
  const copy = structuredClone(record) as unknown as TraitDefinitionDocument;
  return { ...copy, id: entry.id, version: entry.version };
}

/**
 * Validates complete source: manifest, actual resource bytes and supplied dependency
 * artifacts. Every refusal is a WorldPackError with a stable code and a source path.
 */
export async function validateWorldPackSource(
  input: unknown,
  ports: WorldPackPorts,
): Promise<{
  readonly pack: ValidatedWorldPack;
  /** The source's `manifest.materialClasses`, already applied to `pack.definitions` and kept there. */
  readonly materialClasses: readonly MaterialClassRecord[];
  /** Materials of the unfilled definitions that only a decision can class. */
  readonly freeTextMaterials: readonly string[];
  /** The source's `manifest.facts`, as `pack.facts` holds it. */
  readonly facts: readonly PlainFactRecord[];
  /** The source's `manifest.elementClasses`, as `pack.elementClasses` holds it. */
  readonly elementClasses: readonly ElementClassRecord[];
  /** Things then places of the visitor policy with facts the record lacks. */
  readonly factSubjects: readonly FactSubject[];
  readonly checkProposedFacts?: (facts: readonly PlainFactRecord[]) => void;
  /** The source lacks a file its policy names, or the policy withholds some: `refusal` stands unless it builds `builtAs`. */
  readonly copyOf?: { readonly builtAs: string; readonly refusal: Error };
  /** The SHA-256 of the visitor policy a published copy has; absent when it withholds nothing. */
  readonly publishedPolicyHash?: string;
}> {
  const conflicts = new PolicyConflicts();
  try {
    return await validateSource(input, ports, conflicts);
  } catch (error) {
    // A fatal source error can stop validation, but must preserve earlier findings.
    return conflicts.rethrow(error);
  }
}

async function validateSource(input: unknown, ports: WorldPackPorts, conflicts: PolicyConflicts) {
  const limits = resolveWorldPackLimits(ports);
  const top = exact(
    input,
    ["manifest", "resources", "dependencyArtifacts"],
    ["media", "builtAs"],
    "source",
  );
  if (!isRecord(top.manifest)) return fail("MALFORMED_SOURCE", "manifest", "expected a record");
  const artifacts = array(top.dependencyArtifacts, "source.dependencyArtifacts").map(
    (item, index) => artifactRef(item, `source.dependencyArtifacts[${index}]`),
  );
  if (!isRecord(top.resources))
    return fail("MALFORMED_SOURCE", "source.resources", "expected a resource inventory");
  const resources = new Map<string, Uint8Array>();
  const names = Object.keys(top.resources).sort(compareText);
  if (names.length > limits.resources)
    fail("LIMIT_EXCEEDED", "source.resources", "too many resources");
  for (const name of names) {
    const path = `resources[${JSON.stringify(name)}]`;
    resourcePath(name, path);
    const bytes = top.resources[name];
    if (!(bytes instanceof Uint8Array)) fail("MALFORMED_SOURCE", path, "expected resource bytes");
    if (bytes.byteLength > limits.resourceBytes)
      fail("LIMIT_EXCEEDED", path, "resource exceeds the byte limit");
    resources.set(name, bytes);
  }
  const { builtAs } = top;
  if (builtAs !== undefined && typeof builtAs !== "string")
    return fail("MALFORMED_SOURCE", "source.builtAs", "expected a content hash");
  const media = new Map<string, PackMedia>();
  if (Object.hasOwn(top, "media")) {
    if (!isRecord(top.media))
      return fail("MALFORMED_SOURCE", "source.media", "expected a file inventory");
    for (const name of Object.keys(top.media).sort(compareText)) {
      const path = `media[${JSON.stringify(name)}]`;
      const { bytes, type } = exact(top.media[name], ["bytes"], ["type"], path);
      if (type !== undefined && typeof type !== "string")
        return fail("MALFORMED_SOURCE", `${path}.type`, "expected a media type");
      if (!(bytes instanceof Uint8Array))
        return fail("MALFORMED_SOURCE", path, "expected file bytes and their media type");
      media.set(name, { bytes, ...(type !== undefined && { type }) });
    }
  }

  const { report } = conflicts;
  const manifest = exact(
    top.manifest,
    MANIFEST_FIELDS,
    ["cueBindings", "materialClasses", "facts", "elementClasses", "openingRun"],
    "manifest",
    undefined,
    report,
  );
  if (manifest.schemaVersion !== WORLD_PACK_SCHEMA_VERSION)
    fail("UNSUPPORTED_SCHEMA_VERSION", "manifest.schemaVersion", "only schema version 2");
  // Every part is read before one that can't be stops the rest, which rests on them all.
  let unread = false;
  const part = <T>(read: () => T): T => {
    const value = checkGroup(report, read);
    unread ||= value === undefined;
    return value as T;
  };
  const id = part(() => identity(manifest.id, "manifest.id"));
  const version = part(() => {
    const version = text(manifest.version, "manifest.version", "INVALID_VERSION");
    semver(version, "manifest.version");
    return version;
  });
  const engineCompatibility = part(() => {
    const at = "manifest.engineCompatibility";
    const accepted = text(manifest.engineCompatibility, at, "INVALID_VERSION_RANGE");
    if (!inRange(semver(WORLD_PACK_ENGINE_VERSION, "engine"), range(accepted, at)))
      fail("ENGINE_INCOMPATIBLE", at, "engine version is not accepted");
    return accepted;
  });

  const dependencyIds = new Set<string>();
  const readDependency = (raw: unknown, index: number): ResolvedDependency => {
    const loc = `manifest.dependencies[${index}]`;
    const { dependencyId, versionRange } = readTogether<
      Record<"dependencyId" | "versionRange", string>
    >((attempt, tell) => {
      const record = exact(raw, ["id", "versionRange"], [], loc, undefined, tell);
      const at = `${loc}.versionRange`;
      return {
        dependencyId: attempt(() => identity(record.id, `${loc}.id`)),
        versionRange: attempt(() => {
          const wanted = text(record.versionRange, at, "INVALID_VERSION_RANGE");
          range(wanted, at);
          return wanted;
        }),
      };
    });
    const bounds = range(versionRange, `${loc}.versionRange`);
    if (dependencyId === id)
      fail("DEPENDENCY_CYCLE", `${loc}.id`, "a pack cannot depend on itself");
    if (dependencyIds.has(dependencyId)) fail("DUPLICATE_IDENTITY", loc, "duplicate dependency");
    dependencyIds.add(dependencyId);
    const candidates = artifacts.filter((artifact) => artifact.packId === dependencyId);
    if (candidates.length === 0)
      fail("MISSING_DEPENDENCY", loc, "no artifact supplied for the dependency");
    const matches = candidates.filter((artifact) => inRange(semver(artifact.version, loc), bounds));
    if (matches.length === 0)
      fail("INCOMPATIBLE_DEPENDENCY", loc, "no supplied artifact satisfies the range");
    if (matches.length > 1)
      fail("AMBIGUOUS_DEPENDENCY", loc, "several supplied artifacts satisfy the range");
    const [match] = matches;
    return {
      id: dependencyId,
      versionRange,
      version: match!.version,
      contentHash: match!.contentHash,
    };
  };
  // Nothing else in a pack rests on what it depends on.
  const dependencies =
    checkGroup(report, () =>
      readAll(report, array(manifest.dependencies, "manifest.dependencies"), readDependency),
    ) ?? [];
  dependencies.sort((left, right) => compareText(left.id, right.id));

  const componentRegistry = createInitialComponentRegistry();
  const declared = new Set<string>();
  const components = part(() =>
    readAll(report, array(manifest.components, "manifest.components"), (raw, index) => {
      const loc = `manifest.components[${index}]`;
      const component = readTogether<{ type: string; version: number }>((attempt, tell) => {
        const record = exact(raw, ["type", "version"], [], loc, undefined, tell);
        return {
          type: attempt(() => text(record.type, `${loc}.type`)),
          version: attempt(() => positiveVersion(record.version, `${loc}.version`)),
        };
      });
      const { type, version } = component;
      if (declared.has(type)) report("DUPLICATE_IDENTITY", loc, "duplicate component declaration");
      declared.add(type);
      relocate("", () => componentRegistry.lookup(type, version, loc));
      return component;
    }).sort((left, right) => compareText(left.type, right.type)),
  );

  const catalog = catalogOf(ports);
  const capabilities = part(() =>
    parseCapabilities(manifest.capabilities, catalog, limits, report),
  );
  const seedCommands =
    checkGroup(report, () =>
      parseSeedCommands(manifest.seedCommands, catalog, ports, limits, report),
    ) ?? [];

  const claimed = new Set<string>();
  const refsOf = (field: string) => part(() => parseRefs(manifest, field, claimed, report));
  const archetypes = refsOf("archetypes");
  const traits = refsOf("traits");
  const spaces = refsOf("spaces");
  const rules = refsOf("rules");
  const actors = refsOf("actors");
  const policies = refsOf("policies");
  const cognitive = refsOf("cognitiveSeeds");
  const assets = part(() => parseAssets(manifest, report));
  const cueBindings = part(() => parseCueBindings(manifest, assets, report));
  const migrationRefs = refsOf("migrations");
  const randomStreams = part(() => parseRandomStreams(manifest, report));
  const materialClasses = part(() => parseMaterialClasses(manifest, report));
  const facts = part(() => parseFacts(manifest, report));
  const elementClasses = part(() => parseElementClasses(manifest, report));
  const expected = part(() =>
    hash(manifest.expectedSeedProjectionHash, "manifest.expectedSeedProjectionHash"),
  );
  if (unread) conflicts.refuseIfAny();
  const capabilityKeys = new Set(capabilities.map((item) => commandKey(item.id, item.version)));

  const bytesOf = new Map<string, Uint8Array>();
  const unreadable = new Map<string, WorldPackError>();
  const leaveOut = (path: string, fault: WorldPackError) => {
    unreadable.set(path, fault);
    conflicts.report(fault.code, fault.path, fault.message);
  };
  // A published copy's visitor policy can't match its hash: the whole copy must build `builtAs`.
  let withheld:
    | { readonly mismatch: Error; readonly loc: string; readonly sha256: string }
    | undefined;
  for (const { entry, loc } of [
    ...archetypes,
    ...traits,
    ...spaces,
    ...rules,
    ...actors,
    ...policies,
    ...cognitive,
    ...migrationRefs,
  ]) {
    const bytes = resources.get(entry.path);
    if (bytes === undefined) {
      const message = "resource bytes not supplied";
      leaveOut(entry.path, new WorldPackError("MISSING_RESOURCE", `${loc}.path`, message));
      continue;
    }
    const actual = await ports.sha256(bytes);
    if (actual !== entry.sha256) {
      const mismatch = new WorldPackError(
        "HASH_MISMATCH",
        `${loc}.sha256`,
        `declared hash differs from the supplied bytes: expected ${entry.sha256}, actual ${actual}`,
      );
      if (builtAs === undefined || withheld || !withholds(bytes, loc)) {
        leaveOut(entry.path, mismatch);
        continue;
      }
      withheld = { mismatch, loc, sha256: actual };
    }
    bytesOf.set(entry.path, bytes);
  }
  for (const name of names)
    if (!claimed.has(name))
      conflicts.report(
        "UNREFERENCED_RESOURCE",
        `resources[${JSON.stringify(name)}]`,
        "no manifest reference",
      );
  // Too much rests on a policy to go on without one. Any other file stops only its own checks.
  if (policies.some(({ entry }) => unreadable.has(entry.path))) conflicts.refuseIfAny();

  const decode = ({ entry, loc }: Located<ResourceEntry>) => {
    const fault = unreadable.get(entry.path);
    if (fault) throw fault;
    return decodeResource(bytesOf.get(entry.path)!, loc);
  };

  const clocks: ClockPolicy[] = [];
  let clockPolicySeen = false;
  const behaviors: WorldBehaviorPolicy[] = [];
  const visitorNames = new VisitorNames();
  let actorCommandPolicySeen = false;
  let crisisReferralPolicySeen = false;
  let aiDisclosurePolicySeen = false;
  let perceptionPolicySeen = false;
  let behaviorPolicySeen = false;
  let perceptionPolicy: Rec | undefined;
  let beliefPolicySeen = false;
  let relationshipPolicySeen = false;
  let materialityPolicySeen = false;
  let consolidationPolicySeen = false;
  let disclosurePolicySeen = false;
  let deedPolicySeen = false;
  let externalObservationPolicySeen = false;
  let graphExtractionPolicySeen = false;
  let visitorPolicySeen = false;
  let generatorSeen = false;
  let visitorPolicy: VisitorPolicy | undefined;
  let visitorPolicyLoc = "";
  let visitorPolicyPath = "";
  let deathPolicySeen = false;
  let ecologyEnvelopePolicySeen = false;
  let structural: { catalog: StructuralRelationshipCatalog; loc: string } | undefined;
  const actorIds = new Set(actors.map((item) => item.entry.id));
  const checkPolicy = (policy: (typeof policies)[number]) => {
    const decoded = decode(policy);
    if (isRecord(decoded) && decoded.type === MATERIALITY_POLICY_TYPE) {
      if (materialityPolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one materiality policy");
      materialityPolicySeen = true;
      const value = exact(decoded, ["type", "weights"], [], policy.loc, "INVALID_POLICY");
      const fields = [
        "semanticImportance",
        "relationshipRelevance",
        "memberRelevance",
        "novelty",
        "consequence",
        "unresolvedPromises",
        "lifecycle",
        "safety",
        "currentInterest",
      ];
      const weights = exact(value.weights, fields, [], `${policy.loc}.weights`, "INVALID_POLICY");
      for (const field of fields)
        nonNegativeInteger(weights[field], `${policy.loc}.weights.${field}`, "INVALID_POLICY");
      return;
    }
    if (isRecord(decoded) && decoded.type === ACTOR_COMMAND_POLICY_TYPE) {
      if (actorCommandPolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one actor command policy");
      actorCommandPolicySeen = true;
      readTogether<void>((_, report) =>
        checkActorCommandPolicy(decoded, capabilities, actorIds, policy.loc, report),
      );
      return;
    }
    if (isRecord(decoded) && decoded.type === CRISIS_REFERRAL_POLICY_TYPE) {
      if (crisisReferralPolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one crisis referral policy");
      crisisReferralPolicySeen = true;
      checkCrisisReferralPolicy(decoded, policy.loc);
      return;
    }
    if (isRecord(decoded) && decoded.type === AI_DISCLOSURE_POLICY_TYPE) {
      if (aiDisclosurePolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one AI disclosure policy");
      aiDisclosurePolicySeen = true;
      checkAiDisclosurePolicy(decoded, policy.loc);
      return;
    }
    if (isRecord(decoded) && decoded.type === PERCEPTION_POLICY_TYPE) {
      if (perceptionPolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one perception policy");
      perceptionPolicySeen = true;
      readTogether<void>((_, report) =>
        checkPerceptionPolicy(decoded, actorIds, policy.loc, report),
      );
      perceptionPolicy = decoded;
      return;
    }
    if (isRecord(decoded) && decoded.type === BELIEF_POLICY_TYPE) {
      if (beliefPolicySeen) fail("DUPLICATE_POLICY", policy.loc, "at most one belief policy");
      beliefPolicySeen = true;
      checkBeliefPolicy(decoded, actorIds, policy.loc);
      return;
    }
    if (isRecord(decoded) && decoded.type === RELATIONSHIP_POLICY_TYPE) {
      if (relationshipPolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one relationship policy");
      relationshipPolicySeen = true;
      checkRelationshipPolicy(decoded, actorIds, policy.loc);
      return;
    }
    if (isRecord(decoded) && decoded.type === CONSOLIDATION_POLICY_TYPE) {
      if (consolidationPolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one consolidation policy");
      consolidationPolicySeen = true;
      checkConsolidationPolicy(
        decoded,
        `${policy.entry.id}@${policy.entry.version}`,
        actorIds,
        policy.loc,
      );
      return;
    }
    if (isRecord(decoded) && decoded.type === DISCLOSURE_POLICY_TYPE) {
      if (disclosurePolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one disclosure policy");
      disclosurePolicySeen = true;
      checkDisclosurePolicy(decoded, actorIds, policy.loc);
      return;
    }
    if (isRecord(decoded) && decoded.type === DEED_POLICY_TYPE) {
      if (deedPolicySeen) fail("DUPLICATE_POLICY", policy.loc, "at most one deed policy");
      deedPolicySeen = true;
      checkDeedPolicy(decoded, policy.loc);
      return;
    }
    if (isRecord(decoded) && decoded.type === "clockgrove.graph-extraction-policy") {
      if (graphExtractionPolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one graph extraction policy");
      graphExtractionPolicySeen = true;
      checkGraphExtractionPolicy(decoded, policy.loc);
      return;
    }
    if (isRecord(decoded) && decoded.type === EXTERNAL_OBSERVATION_POLICY_TYPE) {
      if (externalObservationPolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one external observation policy");
      externalObservationPolicySeen = true;
      try {
        const { previewCapture } = decodeExternalObservationPolicy(decoded);
        if (
          previewCapture &&
          (!actorIds.has(previewCapture.actorId) ||
            !spaces.some(({ entry }) => entry.id === previewCapture.spaceId))
        ) {
          throw new Error("previewCapture audience must name a pack actor and space");
        }
      } catch (error) {
        fail("INVALID_POLICY", policy.loc, error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (isRecord(decoded) && decoded.type === STRUCTURAL_RELATIONSHIPS_TYPE) {
      if (structural)
        fail("DUPLICATE_POLICY", policy.loc, "at most one structural relationship catalog");
      try {
        structural = { catalog: decodeStructuralRelationshipCatalog(decoded), loc: policy.loc };
      } catch (error) {
        fail(
          "INVALID_POLICY",
          policy.loc,
          error instanceof Error ? error.message : "invalid structural relationship catalog",
        );
      }
      return;
    }
    if (isRecord(decoded) && decoded.type === ECOLOGY_ENVELOPE_POLICY_TYPE) {
      if (ecologyEnvelopePolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one ecology envelope policy");
      ecologyEnvelopePolicySeen = true;
      parseEcologyEnvelopePolicy(decoded, policy.loc);
      return;
    }
    if (isRecord(decoded) && decoded.type === VISITOR_POLICY_TYPE) {
      if (visitorPolicySeen) fail("DUPLICATE_POLICY", policy.loc, "at most one visitor policy");
      visitorPolicySeen = true;
      const visitor = readVisitorPolicy(decoded, policy.loc, visitorNames, conflicts);
      forEachEntry(visitor.entities, ({ media }, i) => {
        if (media?.withheld && !withheld)
          conflicts.report(
            "INVALID_POLICY",
            `${policy.loc}.entities[${i}].media.withheld`,
            "only a published copy of a built pack withholds",
          );
      });
      visitorPolicy = visitor;
      visitorPolicyLoc = policy.loc;
      visitorPolicyPath = policy.entry.path;
      for (const kind of Object.keys(visitor.actLengths ?? {}))
        if (ports.visitorActs?.includes(kind) === false)
          conflicts.report(
            "INVALID_POLICY",
            `${policy.loc}.actLengths.${kind}`,
            "no such kind of act, or one that never takes time",
          );
      visitor.workActs?.forEach((kind, i) => {
        if (
          ports.visitorActs?.includes(kind) === false ||
          !(
            ports.canRepeatAct?.(visitor, kind) ??
            (ordinaryWorkKind(kind) && visitor.actLengths?.[kind] !== 0)
          )
        )
          conflicts.report(
            "INVALID_POLICY",
            `${policy.loc}.workActs[${i}]`,
            "expected an ordinary timed visitor act",
          );
      });
      visitor.rousing?.forEach(({ event }, i) => {
        if (ports.eventCatalog?.includes(event) === false)
          conflicts.report(
            "INVALID_POLICY",
            `${policy.loc}.rousing[${i}].event`,
            "no such world event",
          );
      });
      forEachEntry(visitor.games, ({ starts, start }, i) => {
        // Visitors' acts and clock changes are journaled too, though no rule can await them.
        if (
          start.on === "event" &&
          !/^(visitor\..+|Visitor.+|ClockPolicyChanged)$/u.test(start.type) &&
          ports.eventCatalog?.includes(start.type) === false
        )
          conflicts.report(
            "INVALID_POLICY",
            `${policy.loc}.games[${i}].start.type`,
            "no such world event",
          );
        const allocation = starts?.allocation;
        if (
          allocation?.by === "seeded" &&
          !randomStreams.some(({ name }) => name === allocation.stream)
        )
          conflicts.report(
            "INVALID_POLICY",
            `${policy.loc}.games[${i}].starts.allocation.stream`,
            "start stream is not declared in manifest.randomStreams",
          );
      });
      const holdings = visitor.game?.holdings;
      if (holdings && !randomStreams.some((stream) => stream.name === holdings.stream))
        conflicts.report(
          "INVALID_POLICY",
          `${policy.loc}.game.holdings.stream`,
          "holdings stream is not declared in manifest.randomStreams",
        );
      forEachEntry(visitor.holdings, ({ stream }, i) => {
        if (stream && !randomStreams.some(({ name }) => name === stream))
          conflicts.report(
            "INVALID_POLICY",
            `${policy.loc}.holdings[${i}].stream`,
            "holdings stream is not declared in manifest.randomStreams",
          );
      });
      if (visitor.mobility) {
        checkVisitorReferences(
          conflicts.report,
          visitor.mobility.archetypes,
          archetypes,
          `${policy.loc}.mobility.archetypes`,
        );
        visitor.mobility.bindings.forEach((binding, i) => {
          if (binding.scopeType === "world" && binding.scopeId !== id)
            conflicts.report(
              "INVALID_POLICY",
              `${policy.loc}.mobility.bindings[${i}].scopeId`,
              "expected this pack's ID",
            );
        });
      }
      checkVisitorReferences(conflicts.report, visitor.spaces, spaces, `${policy.loc}.spaces`);
      checkVisitorReferences(conflicts.report, visitor.entities, actors, `${policy.loc}.entities`);
      const mobilityOf = (objectId: string) => {
        const actor = actors.find((item) => item.entry.id === objectId);
        // Without a readable actor its own fault is told already.
        const record = actor && checkGroup(conflicts.report, () => decode(actor));
        if (!isRecord(record) || unreadIn(visitor).has("mobility")) return "unknown";
        const archetypeId = isRecord(record.archetype) ? record.archetype.id : undefined;
        return visitor.mobility?.archetypes.find(({ id }) => id === archetypeId);
      };
      forEachEntry(visitor.games, ({ needs }, i) => {
        needs?.forEach(({ when }, j) => {
          if (
            when.kind !== "pickup" &&
            when.kind !== "drop" &&
            when.kind !== "take" &&
            when.kind !== "put"
          )
            return;
          const at = `${policy.loc}.games[${i}].needs[${j}].when`;
          const profile = mobilityOf(when.objectId);
          if (!profile || (profile !== "unknown" && profile.mobility === "anchored"))
            conflicts.report(
              "INVALID_POLICY",
              `${at}.objectId`,
              "expected a movable visitor object",
            );
          if (when.kind !== "put" && when.kind !== "take") return;
          const holder = mobilityOf(when.containerId);
          if (
            when.containerId === when.objectId ||
            !holder ||
            (holder !== "unknown" && !holder.container)
          )
            conflicts.report(
              "INVALID_POLICY",
              `${at}.containerId`,
              "expected a separate visitor container",
            );
        });
      });
      // A character's entity whose archetype a visitor may carry is something a visitor can move.
      visitor.game?.characters?.forEach((character, i) => {
        const profile = mobilityOf(character.id);
        const entity = visitor.entities.find(({ id }) => id === character.id)!;
        const why =
          profile !== "unknown" &&
          characterEntityMovable(entity, visitor.mobility?.bindings, profile);
        if (why)
          conflicts.report(
            "INVALID_POLICY",
            `${policy.loc}.game.characters[${i}].id`,
            movableCharacterMessage(entity, why),
          );
      });
      return;
    }
    if (isRecord(decoded) && decoded.type === WORLD_GENERATOR_TYPE) {
      if (generatorSeen) fail("DUPLICATE_POLICY", policy.loc, "at most one world generator");
      generatorSeen = true;
      const generator = parseWorldGenerator(decoded, policy.loc);
      const kinds = new Set(archetypes.map(({ entry }) => entry.id));
      generator.items.forEach((part, i) => {
        if (!kinds.has(part.archetype))
          fail(
            "INVALID_POLICY",
            `${policy.loc}.items[${i}].archetype`,
            "expected a manifest archetype",
          );
      });
      return;
    }
    if (isRecord(decoded) && decoded.type === "clockgrove.death-policy") {
      if (deathPolicySeen) fail("DUPLICATE_POLICY", policy.loc, "at most one death policy");
      deathPolicySeen = true;
      const allowed = ["type", "schemaVersion", "privateMemories"];
      for (const key of Object.keys(decoded)) {
        if (!allowed.includes(key))
          fail("UNKNOWN_FIELD", `${policy.loc}.${key}`, "unknown death policy field");
      }
      for (const key of allowed) {
        if (!Object.hasOwn(decoded, key))
          fail("MISSING_FIELD", `${policy.loc}.${key}`, "required death policy field");
      }
      if (decoded.schemaVersion !== 1)
        fail(
          "INVALID_POLICY",
          `${policy.loc}.schemaVersion`,
          "expected death policy schema version 1",
        );
      if (decoded.privateMemories !== "retain" && decoded.privateMemories !== "inaccessible")
        fail("INVALID_POLICY", `${policy.loc}.privateMemories`, "expected retain or inaccessible");
      return;
    }
    if (isRecord(decoded) && decoded.type === SUCCESSOR_POLICY_TYPE) {
      try {
        decodeSuccessorPolicy(decoded);
      } catch (error) {
        fail("INVALID_POLICY", policy.loc, error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (isRecord(decoded) && decoded.type === BEHAVIOR_POLICY_TYPE) {
      if (behaviorPolicySeen)
        fail("DUPLICATE_POLICY", policy.loc, "at most one world behaviour policy");
      behaviorPolicySeen = true;
      const behavior = parseBehaviorPolicy(
        decoded,
        id,
        version,
        policy.loc,
        archetypes.map(({ entry }) => `${entry.id}@${entry.version}`),
      );
      behavior.amounts?.kinds.forEach((kind, i) => {
        const at = `${policy.loc}#policy.amounts.kinds[${i}]`;
        visitorNames.add(kind.one, `${at}.one`, conflicts.report);
        visitorNames.add(kind.many, `${at}.many`, conflicts.report);
        kind.names?.forEach((name, j) =>
          visitorNames.add(name, `${at}.names[${j}]`, conflicts.report),
        );
      });
      for (const fight of behavior.amounts?.clashes ?? []) {
        if (
          !actorIds.has(fight.left.objectId) ||
          !actorIds.has(fight.right.objectId) ||
          !spaces.some(({ entry }) => entry.id === fight.spaceId)
        )
          conflicts.report("INVALID_POLICY", policy.loc, "unknown clash group or ground");
        if (fight.chance && !randomStreams.some(({ name }) => name === "clash"))
          conflicts.report(
            "INVALID_POLICY",
            policy.loc,
            "declare the clash random stream for even odds",
          );
      }
      const repertoire = behavior.utility?.repertoire;
      if (repertoire !== undefined) {
        for (const field of ["choiceStream", "timingStream"] as const) {
          if (!randomStreams.some((stream) => stream.name === repertoire[field]))
            conflicts.report(
              "INVALID_POLICY",
              `${policy.loc}#policy.utility.repertoire.${field}`,
              "routine stream is not declared in manifest.randomStreams",
            );
        }
      }
      const isActor = (id: string) => id === MENDED || actorIds.has(id);
      const isSpace = (id: string) => id === MENDED || spaces.some(({ entry }) => entry.id === id);
      for (const unknown of everyUnknown(behavior.ownership, (ownership) =>
        ownershipDisagreement({ ...behavior, ownership }, { thing: isActor, space: isSpace }),
      ))
        conflicts.report(
          "INVALID_POLICY",
          `${policy.loc}#policy.ownership.${unknown}`,
          "unknown reference",
        );
      for (const absent of everyUnknown(behavior.stances, (stances) =>
        stancesDisagreement(stances, {
          character: isActor,
          thing: (id) =>
            isActor(id) ||
            isSpace(id) ||
            behavior.plots?.entries.some((plot) => plot.id === id) === true,
        }),
      ))
        conflicts.report(
          "INVALID_POLICY",
          `${policy.loc}#policy.stances.${absent}`,
          "unknown reference",
        );
      behaviors.push(behavior);
      return;
    }
    if (!isRecord(decoded) || decoded.type !== CLOCK_POLICY_TYPE)
      fail(
        "UNSUPPORTED_POLICY",
        policy.loc,
        `only ${CLOCK_POLICY_TYPE}, ${MATERIALITY_POLICY_TYPE}, ${BEHAVIOR_POLICY_TYPE}, ${ACTOR_COMMAND_POLICY_TYPE}, ${CRISIS_REFERRAL_POLICY_TYPE}, ${AI_DISCLOSURE_POLICY_TYPE}, ${PERCEPTION_POLICY_TYPE}, ${BELIEF_POLICY_TYPE}, ${RELATIONSHIP_POLICY_TYPE}, ${CONSOLIDATION_POLICY_TYPE}, ${DISCLOSURE_POLICY_TYPE}, ${DEED_POLICY_TYPE}, ${SUCCESSOR_POLICY_TYPE}, ${STRUCTURAL_RELATIONSHIPS_TYPE}, ${EXTERNAL_OBSERVATION_POLICY_TYPE}, ${ECOLOGY_ENVELOPE_POLICY_TYPE}, ${VISITOR_POLICY_TYPE}, ${WORLD_GENERATOR_TYPE} and clockgrove.death-policy policies are supported`,
      );
    if (clockPolicySeen) fail("DUPLICATE_CLOCK_POLICY", policy.loc, "exactly one clock policy");
    clockPolicySeen = true;
    clocks.push(parseClockPolicy(decoded, policy.loc));
  };
  policies.forEach((policy) => checkGroup(conflicts.report, () => checkPolicy(policy)));
  // Assigned inside the callback above, which narrowing does not follow.
  // A failed declaration cannot establish that a required policy or subject is absent.
  const factSubjects =
    visitorPolicySeen && !visitorPolicy
      ? []
      : collectFactSubjects(
          facts,
          visitorPolicy as VisitorPolicy | undefined,
          new Set(archetypes.map(({ entry }) => entry.id)),
          conflicts.report,
        );
  const behaviorPolicy = behaviors[0]
    ? deepFreeze(withResourcePerception(behaviors[0], perceptionPolicy))
    : null;
  if (
    visitorPolicy?.playerNeeds &&
    (!behaviorPolicySeen || behaviorPolicy) &&
    !behaviorPolicy?.wellbeing
  )
    conflicts.report(
      "INVALID_POLICY",
      `${visitorPolicyLoc}.playerNeeds`,
      "player needs require wellbeing",
    );
  if (visitorPolicy?.waters) {
    const path = visitorPolicyLoc + ".waters";
    if (!behaviorPolicySeen)
      conflicts.report("INVALID_POLICY", path, "water levels require a behavior policy");
    const standing = new Set(
      facts.filter(({ fact }) => fact === "water").map(({ subject }) => subject),
    );
    visitorPolicy.waters.forEach(({ spaceId }, i) => {
      if (standing.has(spaceId))
        conflicts.report(
          "INVALID_POLICY",
          `${path}[${i}].spaceId`,
          "this place already has a water fact",
        );
    });
  }
  const placeOf = (spaceId: string) =>
    behaviorPolicy?.places?.find((place) => place.spaces.includes(spaceId));
  if (
    visitorPolicy &&
    behaviorPolicy?.places &&
    placeOf(visitorPolicy.entrySpaceId) !== behaviorPolicy.places[0]
  )
    conflicts.report(
      "INVALID_POLICY",
      `${visitorPolicyLoc}.entrySpaceId`,
      "players enter a divided world by its first place",
    );
  const leavesPlace = (spaceId: string, exit: string) => {
    const to = visitorPolicy!.spaces
      .find(({ id }) => id === spaceId)
      ?.exits.find(({ name }) => name === exit)?.to;
    return to !== undefined && placeOf(spaceId) !== placeOf(to);
  };
  // Each place keeps its own record, so a door between two would be shut in one and open in the other.
  visitorPolicy?.fastenings?.forEach(({ on }, i) => {
    if ("spaceId" in on && leavesPlace(on.spaceId, on.exit))
      conflicts.report(
        "INVALID_POLICY",
        `${visitorPolicyLoc}.fastenings[${i}].on`,
        "a way between two places cannot be fastened",
      );
  });
  // So would a way that one place's water closes.
  visitorPolicy?.waters?.forEach(({ spaceId, closes }, i) =>
    closes?.forEach(({ exit }, j) => {
      if (leavesPlace(spaceId, exit))
        conflicts.report(
          "INVALID_POLICY",
          `${visitorPolicyLoc}.waters[${i}].closes[${j}].exit`,
          "water cannot close a way between two places",
        );
    }),
  );
  const [clockPolicy] = clocks;
  const characterPaths = new Map<string, string[]>();
  function requireCharacter(id: string, path: string) {
    const paths = characterPaths.get(id);
    if (paths) paths.push(path);
    else characterPaths.set(id, [path]);
  }
  forEachEntry(visitorPolicy?.entities, ({ id, manner }, i) => {
    if (!manner?.home && !manner?.knew && !manner?.trusts) return;
    const at = `${visitorPolicyLoc}.entities[${i}].manner`;
    requireCharacter(id, at);
    forEachEntry(manner.trusts, ({ resident }, j) =>
      requireCharacter(resident, `${at}.trusts[${j}].resident`),
    );
  });
  visitorPolicy?.residentDecisions?.forEach((point, i) => {
    const at = visitorPolicyLoc + ".residentDecisions[" + i + "]";
    if (clockPolicy && clockPolicy.time !== "play")
      conflicts.report(
        "INVALID_POLICY",
        visitorPolicyLoc + ".residentDecisions",
        "resident decisions require time to move with play",
      );
    if (!actorIds.has(point.actorId))
      conflicts.report("INVALID_POLICY", at + ".actorId", "expected an actor");
    requireCharacter(point.actorId, at + ".actorId");
    point.choices.forEach(({ effect }, j) => {
      if (effect.kind === "go" && leavesPlace(point.spaceId, effect.exit))
        conflicts.report(
          "INVALID_POLICY",
          at + ".choices[" + j + "].effect.exit",
          "expected an exit within this place",
        );
    });
  });
  if (visitorPolicy?.residentRounds && clockPolicy && clockPolicy.time !== "play")
    conflicts.report(
      "INVALID_POLICY",
      visitorPolicyLoc + ".residentRounds",
      "resident rounds require time to move with play",
    );
  const games = visitorPolicy?.games;
  const legacy = visitorPolicy?.game;
  if (
    legacy &&
    (ports.requireLivingObjectives ||
      visitorPolicy?.sharedGuests ||
      visitorPolicy?.privateGuests ||
      visitorPolicy?.livingOnly ||
      games ||
      clockPolicy?.time === "play" ||
      clockPolicy?.time === "either")
  ) {
    const missingWin =
      (legacy.win || legacy.expedition || legacy.cave) &&
      !games?.some(
        (game) =>
          isFaulty(game) || game.endings.some((e) => e.result === "win" || e.others === "win"),
      );
    const missingPoints =
      legacy.points?.length && !games?.some((game) => isFaulty(game) || game.score?.points?.length);
    if ((missingWin || missingPoints) && !unreadIn(visitorPolicy!).has("games"))
      conflicts.report(
        "INVALID_POLICY",
        visitorPolicyLoc + ".game",
        "Living worlds read wins from games[].endings with result win and points from games[].score.points. Replace the old game objective.",
      );
  }
  const actKinds =
    ports.visitorActKinds ??
    (ports.visitorActs && [
      ...ports.visitorActs,
      ...Object.values(FIXED_ACT_LENGTHS).flatMap(Object.keys),
    ]);
  forEachEntry(games, (game, i) => {
    game.turns?.characters?.forEach(({ actorId }, j) => {
      if (!actorIds.has(actorId))
        conflicts.report(
          "INVALID_POLICY",
          `${visitorPolicyLoc}.games[${i}].turns.characters[${j}].actorId`,
          "expected an actor declared by the pack",
        );
    });
    game.turns?.phases.forEach((phase, j) => {
      if (phase.rule === "sealed" && actKinds) {
        const uses = visitorPolicy!.entities.flatMap(({ toolUses = [] }) => toolUses);
        // Waiting spends a step and has no entry in the length catalog.
        const known = new Set(["wait", ...actKinds, ...GAME_ACT_ALIASES.values(), ...uses]);
        phase.orders?.kinds.forEach((kind, k) => {
          if (!known.has(kind))
            conflicts.report(
              "INVALID_POLICY",
              `${visitorPolicyLoc}.games[${i}].turns.phases[${j}].orders.kinds[${k}]`,
              "no such kind of act or declared tool use",
            );
        });
      }
      if (!("advance" in phase) || !phase.advance) return;
      if (
        games?.length !== 1 ||
        (game.start.on !== "world" && !isFaulty(game)) ||
        (clockPolicy && clockPolicy.time !== "play")
      )
        conflicts.report(
          "INVALID_POLICY",
          `${visitorPolicyLoc}.games[${i}].turns.phases[${j}].advance`,
          "advancing a round requires a sole game starting with a world whose time moves with play",
        );
    });
  });
  const openingRun =
    clockPolicy && checkGroup(conflicts.report, () => parseOpeningRun(manifest, clockPolicy.epoch));
  // A malformed resource stops its own dependent checks. No partial result can
  // escape because the collected errors are refused before assembling the pack.
  function checkedEntries<T, R>(entries: readonly T[], read: (entry: T) => R) {
    return entries
      .map((entry) => checkGroup(conflicts.report, () => read(entry)))
      .filter((entry) => entry !== undefined);
  }
  for (const seed of cognitive)
    checkGroup(conflicts.report, () => {
      if (!isRecord(decode(seed)))
        fail("MALFORMED_RESOURCE", seed.loc, "expected a cognitive seed record");
    });

  const parsedSpaces = checkedEntries(spaces, (item) => ({
    space: parseSpace(decode(item), item.entry, item.loc, limits),
    loc: item.loc,
  })).sort((left, right) => byIdentity(left.space, right.space));
  if (parsedSpaces.length === spaces.length)
    checkGroup(conflicts.report, () => checkPlaceHierarchy(parsedSpaces));
  const spaceEntries = parsedSpaces.map((item) => item.space);
  const spaceByKey = new Map(spaceEntries.map((item) => [commandKey(item.id, item.version), item]));
  const ruleList = checkedEntries(rules, (item) => ({
    rule: parseRule(decode(item), item.entry, item.loc, ports.commandCatalog),
    entry: item.entry,
    loc: item.loc,
  })).sort(
    (left, right) =>
      compareText(left.rule.id, right.rule.id) || left.rule.version - right.rule.version,
  );
  for (const [i, choice] of (openingRun?.alternatives ?? []).entries())
    if (!rules.some(({ entry }) => entry.id === choice.skipRule))
      conflicts.report(
        "INVALID_RULE",
        "manifest.openingRun.alternatives[" + i + "].skipRule",
        "expected a pack rule",
      );
  // A character perceives only as the perception policy's actor, so another's rule would never fire.
  if (!perceptionPolicySeen || perceptionPolicy) {
    const perceivers = (perceptionPolicy?.actors ?? []) as readonly unknown[];
    for (const { rule, loc } of ruleList)
      if (rule.trigger.kind === "perception" && !perceivers.includes(rule.trigger.characterId))
        conflicts.report(
          "INVALID_RULE",
          `${loc}#rule.trigger.characterId`,
          "expected an actor of the pack's perception policy",
        );
  }

  const migrations =
    checkGroup(conflicts.report, () =>
      checkMigrationChains(
        migrationRefs.map((item) =>
          parseMigration(decode(item), item.entry, item.loc, version, catalog, ports),
        ),
        version,
      ),
    ) ?? [];

  const traitDefinitions = checkedEntries(traits, (trait) => ({
    ...definition(decode(trait), trait.entry, trait.loc, false),
    located: trait,
  }));
  const archetypeDefinitions = checkedEntries(archetypes, (item) => ({
    ...definition(decode(item), item.entry, item.loc, true),
    located: item,
  }));
  // Actors whose place or components a reported fault leaves unknown.
  const unsure = new Set<string>();
  const actorDefinitions = checkedEntries(actors, (item) => {
    const record = exact(
      decode(item),
      ["id", "archetype", "traits", "overrides", "capabilities"],
      ["placement", "lifecycle", "initialGoals"],
      item.loc,
      "MALFORMED_RESOURCE",
    );
    resourceIdentity(record, item.entry, item.loc);
    const archetype = exact(
      record.archetype,
      ["id", "version"],
      [],
      `${item.loc}.archetype`,
      "MALFORMED_RESOURCE",
    );
    const archetypeRef = {
      id: text(archetype.id, `${item.loc}.archetype.id`, "MALFORMED_RESOURCE"),
      version: positiveVersion(archetype.version, `${item.loc}.archetype.version`),
    };
    const traitRefs = refs(record.traits, `${item.loc}.traits`);
    const overrides = resourceList(record.overrides, `${item.loc}.overrides`);
    const bound = refs(record.capabilities, `${item.loc}.capabilities`);
    const boundKeys = new Set<string>();
    bound.forEach((ref, index) => {
      const key = commandKey(ref.id, ref.version);
      const at = `${item.loc}.capabilities[${index}]`;
      if (!capabilityKeys.has(key))
        conflicts.report(
          "UNKNOWN_CAPABILITY",
          at,
          "capability is not declared in manifest.capabilities",
        );
      if (boundKeys.has(key)) conflicts.report("DUPLICATE_IDENTITY", at, "capability bound twice");
      boundKeys.add(key);
    });
    let placement: ActorPlacement | null = null;
    if (Object.hasOwn(record, "placement")) {
      const at = `${item.loc}.placement`;
      const raw = exact(record.placement, ["space", "coordinates"], [], at, "MALFORMED_RESOURCE");
      const [spaceRef] = refs([raw.space], `${at}.space`);
      const space = spaceByKey.get(commandKey(spaceRef!.id, spaceRef!.version));
      if (space === undefined) {
        unsure.add(item.entry.id);
        const { id, version } = spaceRef!;
        if (!spaces.some(({ entry }) => entry.id === id && entry.version === version))
          conflicts.report(
            "UNKNOWN_SPACE",
            `${at}.space`,
            "space is not declared in manifest.spaces",
          );
      }
      const coordinates = resourceList(raw.coordinates, `${at}.coordinates`);
      if (space && coordinates.length !== space.frame.dimensions)
        fail("INVALID_PLACEMENT", `${at}.coordinates`, "coordinate count differs from the frame");
      coordinates.forEach((coordinate, index) => {
        if (typeof coordinate !== "bigint")
          fail("INVALID_PLACEMENT", `${at}.coordinates[${index}]`, "expected a bigint");
      });
      if (
        space &&
        space.regions.length > 0 &&
        !space.regions.some((region) => regionContains(region, coordinates as bigint[]))
      )
        fail(
          "INVALID_PLACEMENT",
          `${at}.coordinates`,
          "coordinates lie outside every region of the space",
        );
      placement = { space: spaceRef!, coordinates: coordinates as bigint[] };
    }
    let lifecycle: ActorLifecycleSeed | null = null;
    if (Object.hasOwn(record, "lifecycle")) {
      const at = `${item.loc}#lifecycle`;
      const raw = exact(
        record.lifecycle,
        ["householdId", "parentIds", "generation", "bornAt"],
        [],
        at,
        "MALFORMED_RESOURCE",
      );
      const householdId = text(raw.householdId, `${at}.householdId`, "MALFORMED_RESOURCE");
      if (!Array.isArray(raw.parentIds))
        fail("MALFORMED_RESOURCE", `${at}.parentIds`, "expected an array");
      const parentIds = raw.parentIds.map((parent: unknown) => {
        try {
          return decodeOpaqueId(parent as string, "ObjectId") as string;
        } catch {
          return fail("MALFORMED_RESOURCE", `${at}.parentIds`, "expected object ids");
        }
      });
      parentIds.forEach((parent, index) => {
        if (index > 0 && compareText(parentIds[index - 1]!, parent) >= 0)
          fail("MALFORMED_RESOURCE", `${at}.parentIds`, "expected sorted unique parent ids");
      });
      const generation = nonNegativeInteger(
        raw.generation,
        `${at}.generation`,
        "MALFORMED_RESOURCE",
      );
      if (typeof raw.bornAt !== "bigint" || raw.bornAt < 0n)
        fail("MALFORMED_RESOURCE", `${at}.bornAt`, "expected a nonnegative bigint");
      lifecycle = { householdId, parentIds, generation, bornAt: raw.bornAt };
    }
    const initialGoals = record.initialGoals;
    if (
      initialGoals !== undefined &&
      (placement === null ||
        typeof initialGoals !== "string" ||
        initialGoals.trim() === "" ||
        initialGoals.includes("\0") ||
        !initialGoals.isWellFormed() ||
        new TextEncoder().encode(initialGoals).length > MAX_DOCUMENT_OCTETS)
    )
      fail(
        "MALFORMED_RESOURCE",
        `${item.loc}#initialGoals`,
        `expected a placed actor and nonblank UTF-8 document of at most ${MAX_DOCUMENT_OCTETS} bytes`,
      );
    return {
      located: item,
      archetypeRef,
      traitRefs,
      overrides,
      bound,
      placement,
      lifecycle,
      initialGoals,
    };
  });
  const readActors = new Set(actorDefinitions.map(({ located }) => located.entry.id));
  for (const id of actorIds) if (!readActors.has(id)) unsure.add(id);

  // A place reads only its own latches, so what drives its water stands in it.
  visitorPolicy?.waters?.forEach(({ spaceId, driver }, i) => {
    if (typeof driver === "string") return;
    const { on } = visitorPolicy!.fastenings!.find(({ id }) => id === driver.fasteningId)!;
    const at =
      "spaceId" in on
        ? on.spaceId
        : actorDefinitions.find(({ located }) => located.entry.id === on.entityId)?.placement?.space
            .id;
    if (at !== undefined && placeOf(at) !== placeOf(spaceId))
      conflicts.report(
        "INVALID_POLICY",
        `${visitorPolicyLoc}.waters[${i}].driver.fasteningId`,
        "a fastening in another place cannot drive this water",
      );
  });
  const shopResidents = new Set<string>();
  const tills = new Set<string>();
  const receiving = new Set<string>();
  if (structural || behaviorPolicy?.shops) {
    const placed = new Set([
      ...unsure,
      ...actorDefinitions
        .filter((actor) => actor.placement !== null)
        .map((actor) => actor.located.entry.id),
    ]);
    function playerTerms(path: string, actorId: string, tillId: string, receiveId?: string) {
      for (const [field, id] of Object.entries({ actorId, tillId, receiveId }))
        if (id !== undefined && !placed.has(id))
          conflicts.report("INVALID_POLICY", `${path}.${field}`, "expected a placed actor");
      shopResidents.add(actorId);
      tills.add(tillId);
      if (receiveId !== undefined) receiving.add(receiveId);
    }
    for (const [index, offer] of behaviorPolicy?.shops?.playerOffers?.entries() ?? []) {
      if (
        "service" in offer &&
        (!placed.has(offer.targetId) ||
          (offer.service === "plot-water" &&
            !behaviorPolicy?.plots?.entries.some((plot) => plot.plantId === offer.targetId)))
      )
        conflicts.report(
          "INVALID_POLICY",
          `policy.shops.playerOffers.${index}.targetId`,
          "expected a placed service target and a plot plant for watering",
        );
      playerTerms(
        `policy.shops.playerOffers.${index}`,
        offer.actorId,
        offer.tillId,
        "receiveId" in offer ? offer.receiveId : undefined,
      );
    }
    for (const [index, listing] of behaviorPolicy?.shops?.listings.entries() ?? []) {
      shopResidents.add(listing.actorId);
      if (listing.tillId !== undefined)
        playerTerms(`policy.shops.listings.${index}`, listing.actorId, listing.tillId);
      const dissent = listing.pricing?.dissent;
      if (dissent && (!placed.has(dissent.actorId) || dissent.actorId === listing.actorId))
        conflicts.report(
          "INVALID_POLICY",
          `policy.shops.listings.${index}.pricing.dissent.actorId`,
          "expected another placed speaker",
        );
      if (listing.pricing && !placed.has(listing.pricing.inputId))
        conflicts.report(
          "INVALID_POLICY",
          `policy.shops.listings.${index}.pricing.inputId`,
          "expected a placed input",
        );
      for (const field of ["actorId", "stockId"] as const)
        if (!placed.has(listing[field]))
          conflicts.report(
            "INVALID_POLICY",
            `policy.shops.listings.${index}.${field}`,
            "expected a placed actor",
          );
    }
    if (structural)
      for (const [index, edge] of structural.catalog.relationships.entries())
        for (const side of ["fromId", "toId"] as const)
          if (!placed.has(edge[side]))
            conflicts.report(
              "INVALID_POLICY",
              `${structural.loc}.relationships[${index}].${side}`,
              "structural relationship endpoint must be a placed actor",
            );
  }
  for (const { components: map, located } of [...traitDefinitions, ...archetypeDefinitions])
    for (const type of Object.keys(map).sort(compareText))
      if (!declared.has(type))
        conflicts.report(
          "UNDECLARED_COMPONENT",
          `${located.loc}#components[${JSON.stringify(type)}]`,
          "component type is not declared in manifest.components",
        );
  for (const { located, overrides } of actorDefinitions)
    overrides.forEach((override, index) => {
      if (isRecord(override) && typeof override.type === "string" && !declared.has(override.type))
        conflicts.report(
          "UNDECLARED_COMPONENT",
          `${located.loc}#overrides[${index}].type`,
          "component type is not declared in manifest.components",
        );
    });

  const tenantId = decodeOpaqueId("pack-validation", "TenantId");
  const worldId = decodeOpaqueId("pack-validation-world", "WorldId");
  const timelineId = decodeOpaqueId("pack-validation-timeline", "TimelineId");
  const validationContext = {
    tenantId,
    worldId,
    timelineId,
    simulationTime: MAX_SIM_TIME as SimTimeMs,
    spatialFrames: [],
  };
  const registry = createDefinitionRegistry();
  const keyOf = (ref: Ref) => JSON.stringify([ref.id, ref.version]);
  // What builds on a definition with a reported fault is not blamed for it.
  const unreadTraits = new Set(traits.map(({ entry }) => keyOf(entry)));
  const unreadArchetypes = new Set(archetypes.map(({ entry }) => keyOf(entry)));
  for (const item of traitDefinitions)
    checkGroup(conflicts.report, () =>
      relocate(item.located.loc, () => {
        const trait = item.record as unknown as TraitDefinition;
        registry.registerTrait(trait);
        // Composition probes only reach traits referenced by an archetype or actor.
        const physics = trait.components["clockgrove.physics"];
        if (physics)
          componentRegistry.validate(
            physics,
            {
              ...validationContext,
              objectId: decodeOpaqueId("pack-validation-object", "ObjectId"),
              expectedArchetype: { id: "pack-validation-archetype", version: 1 },
              expectedTraits: [{ id: trait.id, version: trait.version }],
            },
            'components["clockgrove.physics"]',
          );
        unreadTraits.delete(keyOf(item.located.entry));
      }),
    );
  for (const item of archetypeDefinitions)
    checkGroup(conflicts.report, () =>
      relocate(item.located.loc, () =>
        registry.registerArchetype(item.record as unknown as ArchetypeDefinition),
      ),
    );

  const traitEdges = new Map<string, readonly Ref[]>(
    traitDefinitions.map((item) => [
      JSON.stringify([item.located.entry.id, item.located.entry.version]),
      item.traits,
    ]),
  );
  const archetypeTraits = new Map<string, readonly Ref[]>(
    archetypeDefinitions.map((item) => [
      JSON.stringify([item.located.entry.id, item.located.entry.version]),
      item.traits,
    ]),
  );
  const probe = (
    loc: string,
    objectName: string,
    archetype: Ref,
    traitRefs: readonly Ref[],
    overrides: readonly unknown[],
  ) => {
    let objectId;
    try {
      objectId = decodeOpaqueId(objectName, "ObjectId");
    } catch {
      return fail("INVALID_IDENTITY", loc, "identity cannot be used as an object id");
    }
    const spaceId = decodeOpaqueId("pack-validation-space", "SpaceId");
    const roots = [
      ...(archetypeTraits.get(JSON.stringify([archetype.id, archetype.version])) ?? []),
      ...traitRefs,
    ];
    const traitClosure = closure(roots, traitEdges);
    if (traitClosure.some((trait) => unreadTraits.has(keyOf(trait)))) return;
    return relocate(loc, () =>
      resolveEffectiveObject({
        components: componentRegistry,
        definitions: registry,
        definition: {
          id: objectId,
          worldId,
          archetype,
          traits: traitRefs,
          overrides,
          capabilities: [],
        },
        state: {
          worldId,
          timelineId,
          objectId,
          spaceId,
          components: {},
          lifecycleStatus: "active",
          revision: 0n,
        },
        context: {
          ...validationContext,
          objectId,
          expectedArchetype: archetype,
          expectedTraits: traitClosure,
        },
      } as unknown as Parameters<typeof resolveEffectiveObject>[0]),
    );
  };
  for (const item of archetypeDefinitions) {
    const { id, version } = item.located.entry;
    const resolved = checkGroup(conflicts.report, () =>
      probe(item.located.loc, "pack-validation-object", { id, version }, [], []),
    );
    if (resolved) unreadArchetypes.delete(keyOf(item.located.entry));
  }
  const containers = new Map<string, { containerId: string; path: string }>();
  const inputs = new Set(
    behaviorPolicy?.shops?.listings.flatMap(({ pricing }) => (pricing ? [pricing.inputId] : [])),
  );
  const unavailable = new Set<string>(behaviorPolicy?.ecology?.plants.map((row) => row.objectId));
  const accounts = new Map<string, { placement: ActorPlacement; room: number }>();
  const stock = new Set(behaviorPolicy?.shops?.listings.map((entry) => entry.stockId));
  const roleActors = new Map<string, RoleActor>();
  const rounds = new Map<string, { startSpaceId: string; i: number }>();
  forEachEntry(visitorPolicy?.residentRounds, ({ actorId, startSpaceId }, i) => {
    rounds.set(actorId, { startSpaceId, i });
  });
  for (const item of actorDefinitions) {
    const actorId = item.located.entry.id;
    const resolved = unreadArchetypes.has(keyOf(item.archetypeRef))
      ? undefined
      : checkGroup(conflicts.report, () =>
          probe(item.located.loc, actorId, item.archetypeRef, item.traitRefs, item.overrides),
        );
    if (!resolved) unsure.add(actorId);
    const containment = resolved?.state.components["clockgrove.containment"]?.state;
    const containerId = isRecord(containment) ? containment.containerId : undefined;
    if (typeof containerId === "string") {
      const index = item.overrides.findIndex(
        (one) => isRecord(one) && one.type === "clockgrove.containment",
      );
      const component = index < 0 ? 'components["clockgrove.containment"]' : `overrides[${index}]`;
      const path = `${item.located.loc}#${component}.state.containerId`;
      if (actorIds.has(containerId)) containers.set(actorId, { containerId, path });
      else conflicts.report("UNKNOWN_CONTAINER", path, "container is not an actor of the pack");
    }
    // Only this actor’s component checks depend on a successful resolution.
    if (!resolved || unsure.has(actorId)) continue;
    const components = resolved.state.components;
    const character = !!(
      components["clockgrove.needs"] || components["clockgrove.conversation-mode"]
    );
    if (!item.placement || !character)
      for (const path of characterPaths.get(actorId) ?? [])
        conflicts.report(
          "INVALID_POLICY",
          path,
          "expected a placed character with needs or conversation",
        );
    const assigned = rounds.get(actorId);
    if (assigned) {
      const at = `${visitorPolicyLoc}.residentRounds[${assigned.i}]`;
      if (!character)
        conflicts.report(
          "INVALID_POLICY",
          at + ".actorId",
          "expected a character with needs or conversation",
        );
      if (item.placement?.space.id !== assigned.startSpaceId)
        conflicts.report(
          "INVALID_POLICY",
          at + ".startSpaceId",
          "expected the resident's initial space",
        );
    }
    const resource = components["clockgrove.resource"];
    const pile = resource && resourceSchema.safeParse(resource.state).data;
    if (inputs.has(item.located.entry.id) && !pile)
      conflicts.report("INVALID_POLICY", item.located.loc, "pricing input must be a resource");
    const physics = components["clockgrove.physics"]?.state;
    if (visitorPolicy)
      roleActors.set(actorId, {
        kind: item.archetypeRef.id,
        ...(isRecord(physics) &&
          typeof physics.material === "string" && { material: physics.material }),
        character,
        ...(item.placement && { space: item.placement.space.id }),
        ...(pile && { resourceKind: pile.kind }),
      });
    if (shopResidents.has(actorId) && !character)
      conflicts.report(
        "INVALID_POLICY",
        item.located.loc,
        "expected a resident for player payments",
      );
    if (tills.has(actorId) && pile?.kind !== behaviorPolicy?.shops?.money)
      conflicts.report(
        "INVALID_POLICY",
        item.located.loc,
        "shop till must hold the declared money",
      );
    if (behaviorPolicy?.shops && item.placement) {
      if (
        components["clockgrove.needs"] ||
        components["clockgrove.conversation-mode"] ||
        resolved.state.containerId
      )
        unavailable.add(actorId);
      if (pile?.kind === behaviorPolicy.shops.money && !unavailable.has(actorId))
        accounts.set(actorId, {
          placement: item.placement,
          room: (pile.capacity ?? Number.MAX_SAFE_INTEGER) - pile.quantity,
        });
      if (pile && pile.quantity > 1 && amountKind(behaviorPolicy, pile.kind)?.splits === false)
        unavailable.add(actorId);
    }
    if (behaviorPolicy?.shops && (stock.has(actorId) || receiving.has(actorId))) {
      if (
        !pile ||
        pile.kind === behaviorPolicy.shops.money ||
        (!isBuiltInKind(pile.kind) && !amountKind(behaviorPolicy, pile.kind))
      )
        conflicts.report(
          "INVALID_POLICY",
          item.located.loc,
          "shop stock must be a resource distinct from money",
        );
    }
  }

  for (const [actorId, { path }] of containers) {
    const within = [actorId];
    let next = containers.get(actorId)?.containerId;
    while (next !== undefined && !within.includes(next)) {
      within.push(next);
      next = containers.get(next)?.containerId;
    }
    if (next === actorId)
      conflicts.report(
        "CONTAINER_CYCLE",
        path,
        `a thing cannot be inside itself: ${[...within, actorId].join(" in ")}`,
      );
  }

  const castPolicy = visitorPolicy;
  castPolicy?.entities.filter(({ id }) => unsure.has(id)).forEach(markFaulty);
  const checkNeeds = (record: readonly PlainFactRecord[], pending = false) => {
    if (castPolicy)
      checkGameNeeds(
        castPolicy,
        visitorPolicyLoc,
        conflicts.report,
        roleActors,
        record,
        behaviorPolicy,
        pending,
      );
  };
  checkNeeds(facts, !!ports.factProposal?.budget);
  if (castPolicy)
    checkGroup(conflicts.report, () =>
      checkLivingRoles(
        castPolicy,
        visitorPolicyLoc,
        conflicts.report,
        roleActors,
        behaviorPolicy ?? undefined,
        actKinds,
      ),
    );

  if (behaviorPolicy?.shops) {
    const positions = new Map(
      actorDefinitions.map(({ located, placement }) => [located.entry.id, placement]),
    );
    behaviorPolicy.shops.listings.forEach((listing, index) =>
      checkGroup(conflicts.report, () => {
        if (listing.tillId !== undefined) return;
        if (unsure.has(listing.actorId) || unsure.has(listing.stockId)) return;
        const seller = positions.get(listing.actorId);
        const beside = (place: ActorPlacement | null | undefined) =>
          seller &&
          place &&
          seller.space.id === place.space.id &&
          seller.coordinates.every((value, i) => value === place.coordinates[i]);
        const path = `policy.shops.listings.${index}`;
        const maximum =
          listing.unitPrice +
          (listing.pricing?.replacementCost ?? 0) +
          (listing.pricing?.premium ?? 0);
        const owner = behaviorPolicy.ownership?.belongings?.find(
          (row) => row.objectId === listing.stockId,
        )?.owner;
        if (
          !beside(positions.get(listing.stockId)) ||
          unavailable.has(listing.stockId) ||
          (owner && (owner.kind !== "character" || owner.objectId !== listing.actorId))
        )
          conflicts.report(
            "INVALID_POLICY",
            path + ".stockId",
            "expected available stock beside the seller",
          );
        if (
          !behaviorPolicy.ownership?.belongings?.some(({ owner, objectId }) => {
            const account = accounts.get(objectId);
            if (unsure.has(objectId)) return true;
            return (
              owner?.kind === "character" &&
              owner.objectId === listing.actorId &&
              account &&
              beside(account.placement) &&
              account.room >= maximum
            );
          })
        )
          conflicts.report(
            "INVALID_POLICY",
            path + ".tillId",
            "expected a seller-owned money pile beside the seller with room for payment",
          );
      }),
    );
  }

  if (clockPolicySeen && !clockPolicy) conflicts.refuseIfAny();
  if (clockPolicy === undefined)
    return fail("MISSING_CLOCK_POLICY", "manifest.policies", "a clock policy is required");
  conflicts.refuseIfAny();
  const entries = (list: Located<ResourceEntry>[]) =>
    list.map(({ entry }) => ({ ...entry })).sort(byIdentity);
  const traitDocuments = traitDefinitions
    .map((item) => documentOf(item.record, item.located.entry))
    .sort(byIdentity);
  const archetypeDocuments = archetypeDefinitions
    .map((item) => documentOf(item.record, item.located.entry))
    .sort(byIdentity);
  const { files: mediaFiles, absent } = checkMediaFiles(
    visitorPolicy,
    visitorPolicyLoc,
    media,
    builtAs !== undefined,
  );
  // A published copy withholds every carried file, so one it still names is no part of its pack.
  if (withheld && (absent || withheld.loc !== visitorPolicyLoc)) throw absent ?? withheld.mismatch;
  const refusal = withheld?.mismatch ?? absent;
  let publishedPolicyHash = withheld?.sha256;
  if (!withheld && visitorPolicy?.entities.some(({ media: medium }) => medium?.file)) {
    const own = { [visitorPolicyPath]: bytesOf.get(visitorPolicyPath)! };
    publishedPolicyHash = await ports.sha256(withholdMedia(own).resources[visitorPolicyPath]!);
  }
  const pack: ValidatedWorldPack = {
    schemaVersion: 2,
    id,
    version,
    engineCompatibility,
    dependencies,
    components,
    archetypes: entries(archetypes),
    traits: entries(traits),
    actors: entries(actors),
    policies: entries(policies),
    cognitiveSeeds: entries(cognitive),
    ...(cueBindings.length ? { cueBindings } : {}),
    assets: assets.sort((left, right) => compareText(left.id, right.id)),
    randomStreams,
    expectedSeedProjectionHash: expected,
    ...(openingRun ? { openingRun } : {}),
    ...(structural ? { structuralRelationships: structural.catalog } : {}),
    clockPolicy,
    spaces: spaceEntries,
    rules: ruleList.map((item) => item.rule),
    ruleEntries: ruleList.map((item) => ({ ...item.entry })),
    capabilities,
    seedCommands,
    behaviorPolicy,
    migrations,
    ...(materialClasses.length ? { materialClasses: deepFreeze([...materialClasses]) } : {}),
    ...(facts.length ? { facts: deepFreeze(facts.map((entry) => ({ ...entry }))) } : {}),
    ...(elementClasses.length
      ? { elementClasses: deepFreeze(elementClasses.map((entry) => ({ ...entry }))) }
      : {}),
    ...(mediaFiles.length ? { mediaFiles: deepFreeze(mediaFiles) } : {}),
    definitions: deepFreeze({
      traits: applyMaterialClasses(traitDocuments, materialClasses),
      archetypes: applyMaterialClasses(archetypeDocuments, materialClasses),
      actors: actorDefinitions
        .map(
          (item): ActorDefinitionDocument => ({
            id: item.located.entry.id,
            version: item.located.entry.version,
            archetype: item.archetypeRef,
            traits: item.traitRefs,
            overrides: applyMaterialOverrides(item.overrides, materialClasses),
            capabilities: item.bound,
            placement: item.placement,
            lifecycle: item.lifecycle,
            ...(item.initialGoals === undefined ? {} : { initialGoals: item.initialGoals }),
          }),
        )
        .sort(byIdentity),
    }),
  };
  return {
    ...(builtAs !== undefined && refusal && { copyOf: { builtAs, refusal } }),
    ...(publishedPolicyHash !== undefined && { publishedPolicyHash }),
    pack,
    materialClasses,
    freeTextMaterials: freeTextMaterials(
      [...traitDocuments, ...archetypeDocuments],
      actorDefinitions.flatMap((item) => item.overrides),
    ),
    facts,
    elementClasses,
    factSubjects,
    ...(ports.factProposal?.budget &&
      (castPolicy?.tiredness?.easeOnEat ||
        castPolicy?.games?.some((game) => game.needs?.length)) && {
        checkProposedFacts(record: readonly PlainFactRecord[]) {
          checkNeeds(record);
          conflicts.refuseIfAny();
        },
      }),
  };
}

function checkGraphExtractionPolicy(value: Record<string, unknown>, loc: string): void {
  const number = (input: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) =>
    typeof input === "number" && Number.isSafeInteger(input) && input >= min && input <= max;
  const text = (input: unknown) => typeof input === "string" && input.length > 0;
  const keys = (input: Record<string, unknown>, expected: readonly string[]) =>
    Object.keys(input).length === expected.length && expected.every((key) => key in input);
  const invalid = () =>
    fail(
      "INVALID_POLICY",
      loc,
      "expected bounded graph extraction attribution, confidence floors and gateway policy",
    );
  if (
    !keys(value, [
      "type",
      "extractor",
      "extractorVersion",
      "claimConfidenceFloor",
      "identityConfidenceFloor",
      "budgetMicrousd",
      "alias",
    ]) ||
    !text(value.extractor) ||
    !text(value.extractorVersion) ||
    !number(value.claimConfidenceFloor, 0, 10000) ||
    !number(value.identityConfidenceFloor, 0, 10000) ||
    !number(value.budgetMicrousd)
  )
    invalid();
  const alias = value.alias;
  if (
    !isRecord(alias) ||
    !keys(alias, [
      "alias",
      "policyVersion",
      "maxInputTokens",
      "maxOutputTokens",
      "timeouts",
      "routes",
    ])
  )
    return invalid();
  if (
    !text(alias.alias) ||
    !text(alias.policyVersion) ||
    !number(alias.maxInputTokens, 1) ||
    !number(alias.maxOutputTokens, 1) ||
    !isRecord(alias.timeouts) ||
    !keys(alias.timeouts, ["firstByteMs", "idleMs", "totalMs"]) ||
    !Object.values(alias.timeouts).every((n) => number(n, 1)) ||
    !Array.isArray(alias.routes) ||
    alias.routes.length > 8
  )
    return invalid();
  for (const route of alias.routes) {
    if (
      !isRecord(route) ||
      !keys(route, ["id", "provider", "model", "credential", "priceUsdPerMTok"]) ||
      !text(route.id) ||
      (route.provider !== "vercel-ai-gateway" && route.provider !== "openrouter") ||
      !text(route.model) ||
      !(route.credential === null || text(route.credential)) ||
      !isRecord(route.priceUsdPerMTok) ||
      !keys(route.priceUsdPerMTok, ["input", "output"]) ||
      !Object.values(route.priceUsdPerMTok).every(
        (n) => typeof n === "number" && Number.isFinite(n) && n >= 0,
      )
    )
      return invalid();
  }
}
