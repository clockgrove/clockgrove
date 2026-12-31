import type {
  AnchorGraph,
  MaterialClass,
  RuleDefinition,
  SpatialFrame,
  SpatialRegion,
  WorldBehaviorPolicy,
} from "@clockgrove/domain";

import type { ElementClassRecord, MaterialSortPort } from "../elements.js";
import type { FactProposalPort, PlainFactRecord } from "../facts.js";
import type { WorldPackLimits } from "../limits.js";

export const WORLD_PACK_SCHEMA_VERSION = 2;
export const WORLD_PACK_ENGINE_VERSION = "1.0.0";
export const WORLD_PACK_BUILD_TOOL_VERSION = "clockgrove-world-pack-sdk@0.1.0";
export const NAMED_RANDOM_ALGORITHM = "pure-rand@8.4.2/xoroshiro128plus";
export const MATERIALITY_POLICY_TYPE = "clockgrove.materiality-policy";
export interface MaterialityPolicy {
  readonly type: typeof MATERIALITY_POLICY_TYPE;
  readonly weights: {
    readonly semanticImportance: number;
    readonly relationshipRelevance: number;
    readonly memberRelevance: number;
    readonly novelty: number;
    readonly consequence: number;
    readonly unresolvedPromises: number;
    readonly lifecycle: number;
    readonly safety: number;
    readonly currentInterest: number;
  };
}
export const CLOCK_POLICY_TYPE = "clockgrove.clock-policy";

/** Architecture §8: the one immutable, content-addressed result of a build. */
export interface WorldPackArtifactRef {
  readonly packId: string;
  readonly version: string;
  readonly contentHash: string;
  readonly engineCompatibility: string;
  readonly resourceManifestHash: string;
  readonly assetManifestHash: string;
  readonly migrationSetHash: string;
  readonly buildToolVersion: string;
}

/** Composition ports: the SDK itself performs no hashing or I/O. */
export interface WorldPackPorts {
  /** Simulator genesis, needed when building an unpinned author manifest. */
  readonly seedProjection?: (
    pack: ValidatedWorldPack,
    artifact: WorldPackArtifactRef,
    source: unknown,
  ) => Promise<string>;
  /** Author checks also validate living objectives on packs with no guest or clock mode yet. */
  readonly requireLivingObjectives?: boolean;
  /** Deterministic, type-preserving bytes for a plain value (strings, safe integers, bigint). */
  canonicalBytes(value: unknown): Uint8Array;
  /** Lowercase hexadecimal SHA-256 of the exact bytes. */
  sha256(bytes: Uint8Array): Promise<string>;
  /** Commands rules, capabilities and seed commands may name; an absent catalog is empty. */
  readonly commandCatalog?: readonly { type: string; version: number }[];
  /** Kinds of visitor act a visitor policy may give a length; without it any kind is let through. */
  readonly visitorActs?: readonly string[];
  /** Checks standing work against the engine's default durations when available. */
  readonly canRepeatAct?: (
    policy: { readonly actLengths?: Readonly<Record<string, number>> },
    kind: string,
  ) => boolean;
  /** Full visitor catalog, including acts whose length is fixed. */
  readonly visitorActKinds?: readonly string[];
  /** World events a visitor policy may mark as rousing; without it any event is let through. */
  readonly eventCatalog?: readonly string[];
  /** Size bounds the world's owner raises above DEFAULT_WORLD_PACK_LIMITS; never lowered. */
  readonly limits?: Partial<WorldPackLimits>;
  /** Classifies free-text physics materials at build; without it they get the default class. */
  readonly materialDecision?: MaterialDecisionPort;
  /** Proposes missing plain facts of things and places at build; without it none are asked. */
  readonly factProposal?: FactProposalPort;
  /** Sorts the materials of plain facts into element classes at build; without it none are asked. */
  readonly materialSort?: MaterialSortPort;
}

/** Chooses one class from the engine's closed list for a free-text material. */
export interface MaterialDecisionPort {
  decide(request: {
    readonly material: string;
    readonly classes: readonly MaterialClass[];
  }): Promise<
    | { readonly kind: "chosen"; readonly label: string }
    | { readonly kind: "failed"; readonly code: string }
  >;
  /** How many calls one build may make: a nonnegative safe integer. */
  readonly budget: number;
}

/** The class a build gave a free-text material; `classified` is false for the default fallback. */
export interface MaterialClassRecord {
  readonly material: string;
  readonly class: MaterialClass;
  readonly classified: boolean;
}

export const BEHAVIOR_POLICY_TYPE = "clockgrove.world-behavior-policy";
export const ACTOR_COMMAND_POLICY_TYPE = "clockgrove.actor-command-policy";
export const CRISIS_REFERRAL_POLICY_TYPE = "clockgrove.crisis-referral-policy";
/** The world operator's crisis referral wording; the engine carries none of its own. */
export interface CrisisReferralPolicy {
  readonly type: typeof CRISIS_REFERRAL_POLICY_TYPE;
  readonly version: string;
  readonly text: string;
  readonly resource: string;
  readonly steering: string;
}
export const AI_DISCLOSURE_POLICY_TYPE = "clockgrove.ai-disclosure-policy";
/** The world operator's AI disclosure and minors warning wording; the engine carries none of its own. */
export interface AiDisclosurePolicy {
  readonly type: typeof AI_DISCLOSURE_POLICY_TYPE;
  readonly version: string;
  readonly text: string;
  readonly minorsWarning: string;
}
export const PERCEPTION_POLICY_TYPE = "clockgrove.perception-policy";
export const BELIEF_POLICY_TYPE = "clockgrove.belief-policy";
export const RELATIONSHIP_POLICY_TYPE = "clockgrove.relationship-policy";
export {
  CONSOLIDATION_POLICY_TYPE,
  DEED_POLICY_TYPE,
  DISCLOSURE_POLICY_TYPE,
} from "@clockgrove/contracts";
export const CAPABILITY_KINDS = [
  "inspect",
  "embodied-dialogue",
  "interpreted-perspective",
  "influence",
  "operator-authoring",
] as const;
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];

export interface DefinitionRef {
  readonly id: string;
  readonly version: number;
}

export interface SpaceEntry extends ResourceEntry {
  readonly frame: SpatialFrame;
  readonly regions: readonly SpatialRegion[];
  readonly anchorGraph: AnchorGraph | null;
  /** The space's semantic parent (graph 5), another space of the pack; null for a root. */
  readonly parent: DefinitionRef | null;
}

export interface CapabilityDefinition {
  readonly id: string;
  readonly version: number;
  readonly kind: CapabilityKind;
  readonly commands: readonly {
    readonly type: string;
    readonly version: number;
    readonly actorField?: string;
  }[];
}

export interface SeedCommand {
  readonly key: string;
  readonly type: string;
  readonly version: number;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ActorPlacement {
  readonly space: DefinitionRef;
  readonly coordinates: readonly bigint[];
}

export interface ActorLifecycleSeed {
  readonly householdId: string;
  readonly parentIds: readonly string[];
  readonly generation: number;
  readonly bornAt: bigint;
}

export interface TraitDefinitionDocument {
  readonly id: string;
  readonly version: number;
  readonly traits: readonly DefinitionRef[];
  readonly components: Readonly<Record<string, unknown>>;
  readonly conflictResolutions?: unknown;
}

export interface ActorDefinitionDocument {
  readonly id: string;
  readonly version: number;
  readonly archetype: DefinitionRef;
  readonly traits: readonly DefinitionRef[];
  readonly overrides: readonly unknown[];
  readonly capabilities: readonly DefinitionRef[];
  readonly placement: ActorPlacement | null;
  readonly lifecycle: ActorLifecycleSeed | null;
  /** Operator-installable initial Markdown for this actor’s governed goals.md. */
  readonly initialGoals?: string;
}

export interface PackDefinitions {
  readonly traits: readonly TraitDefinitionDocument[];
  readonly archetypes: readonly TraitDefinitionDocument[];
  readonly actors: readonly ActorDefinitionDocument[];
}

export interface ResourceEntry {
  readonly id: string;
  readonly version: number;
  readonly path: string;
  readonly sha256: string;
}

export interface MigrationStep {
  readonly key: string;
  readonly type: string;
  readonly version: number;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** A manifest migration entry with its validated resource document. */
export interface MigrationEntry extends ResourceEntry {
  readonly fromPackVersion: string;
  readonly toPackVersion: string;
  readonly steps: readonly MigrationStep[];
}

/** One planned migration step; `stepId` is `<migrationId>@<version>/<stepKey>`. */
export interface PlannedMigrationStep {
  readonly stepId: string;
  readonly fromPackVersion: string;
  readonly toPackVersion: string;
  readonly type: string;
  readonly version: number;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** A pack names its assets by identity only; how an asset looks or sounds belongs to the client. */
export interface AssetEntry {
  readonly id: string;
}

export interface CueBinding {
  readonly cue: import("@clockgrove/contracts").SceneCueKind;
  readonly effect?: string;
  readonly sound?: string;
}

export interface RandomStreamEntry {
  readonly name: string;
  readonly algorithm: string;
  readonly algorithmVersion: number;
  readonly seed: string;
  readonly state: readonly number[];
  readonly draws: number;
}

/**
 * How time runs in a world born from the pack: on its own, moved only by what a player does, or
 * whichever of the two the person who starts a private world picks.
 */
export type ClockTime = "own" | "play" | "either";

export interface ClockPolicy {
  /** Absent means "own". */
  readonly time?: ClockTime;
  readonly epoch: bigint;
  readonly wallEpoch: string;
  readonly simulationMillisecondsPerWallMillisecond: number;
  readonly decisionIntervalMs: bigint;
}

export interface ResolvedDependency {
  readonly id: string;
  readonly versionRange: string;
  readonly version: string;
  readonly contentHash: string;
}

/** The normalized (sorted, frozen) facts a build hashes. */
export interface ValidatedWorldPack {
  readonly structuralRelationships?: import("@clockgrove/domain").StructuralRelationshipCatalog;
  readonly schemaVersion: 2;
  readonly id: string;
  readonly version: string;
  readonly engineCompatibility: string;
  readonly dependencies: readonly ResolvedDependency[];
  readonly components: readonly { readonly type: string; readonly version: number }[];
  readonly archetypes: readonly ResourceEntry[];
  readonly traits: readonly ResourceEntry[];
  readonly actors: readonly ResourceEntry[];
  readonly policies: readonly ResourceEntry[];
  readonly cognitiveSeeds: readonly ResourceEntry[];
  readonly assets: readonly AssetEntry[];
  readonly cueBindings?: readonly CueBinding[];
  readonly randomStreams: readonly RandomStreamEntry[];
  readonly expectedSeedProjectionHash: string;
  /** World time after seeding and before the visitor arrives. */
  readonly openingRun?: {
    readonly durationMs: bigint;
    readonly alternatives?: readonly {
      readonly id: string;
      readonly skipRule: string;
      readonly occurrence: number;
    }[];
  };
  readonly clockPolicy: ClockPolicy;
  readonly spaces: readonly SpaceEntry[];
  /** Domain rule definitions sorted by id then version. */
  readonly rules: readonly RuleDefinition[];
  /** Resource entries of `rules`, in the same order. */
  readonly ruleEntries: readonly ResourceEntry[];
  readonly capabilities: readonly CapabilityDefinition[];
  /** Manifest (execution) order. */
  readonly seedCommands: readonly SeedCommand[];
  readonly behaviorPolicy: WorldBehaviorPolicy | null;
  /** Sorted by fromPackVersion. */
  readonly migrations: readonly MigrationEntry[];
  /** `manifest.materialClasses` when not empty; already applied to `definitions`. */
  readonly materialClasses?: readonly MaterialClassRecord[];
  /** `manifest.facts` when not empty, sorted by subject then fact. */
  readonly facts?: readonly PlainFactRecord[];
  /** `manifest.elementClasses` when not empty, sorted by material. */
  readonly elementClasses?: readonly ElementClassRecord[];
  /** The files the pack carries for its things' media, sorted by asset id; absent when none. */
  readonly mediaFiles?: readonly import("../media-files.js").PackMediaFile[];
  readonly definitions: PackDefinitions;
}
