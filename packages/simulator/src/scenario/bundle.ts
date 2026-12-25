import type { DisclosureMemoryKind, ReplySource, VoiceMode } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { worldRegistryIdentity } from "@clockgrove/kernel";
import type { WorldPackArtifactRef } from "@clockgrove/world-pack-sdk";
import type { GenesisBundle } from "../genesis.js";
import type { CompareOperator, EquivalenceField, ScenarioDocument } from "./document.js";
import type { RoutineDiversityReport } from "./routine-diversity.js";
import type { PathSegment } from "./support.js";

export const SCENARIO_BUNDLE_KIND = "clockgrove.scenario-bundle";
export const SCENARIO_BUNDLE_VERSION = 1;

/** A refusal of malformed scenario input: `{ code, path, message }`. */
export interface ScenarioRefusalValue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

/** A record in a run: canonical data whose members the kernel defines. */
export type RunRecord = Readonly<Record<string, unknown>>;

/** What a summarised run keeps of an ordered record list: its length and a chained digest. */
export interface StreamSummary {
  readonly count: number;
  readonly digest: string | null;
}

/** An ordered record list: the records themselves in a full run, a `StreamSummary` in a summarised one. */
export type RecordList = readonly RunRecord[] | StreamSummary;

export interface RandomStreamRecord {
  readonly name: string;
  readonly algorithm: string;
  readonly algorithmVersion: number;
  readonly draws: bigint;
  readonly state: readonly bigint[];
}

export interface ScheduleRecord {
  readonly scheduleId: string;
  readonly kind: string;
  readonly dueAt: bigint;
  readonly payload: unknown;
}

/** One executed plan: the canonical record of the main run or of a variant. */
export interface ScenarioMemoryCitation {
  readonly kind: DisclosureMemoryKind;
  readonly id: string;
  readonly revision: number;
}

export interface ScenarioAnswer {
  readonly mode: Extract<VoiceMode, "cognitive" | "interpreted">;
  readonly step: string;
  readonly actor: string;
  readonly question: string;
  readonly answer: string;
  readonly cited: readonly ScenarioMemoryCitation[];
  readonly withheld: readonly (ScenarioMemoryCitation & { readonly policyRule: string })[];
  /** How the actor knows each thing the answer says about the world; absent when it says none. */
  readonly sources?: readonly ReplySource[];
}

export interface ScenarioRun {
  readonly name: string;
  readonly routineDiversity?: RoutineDiversityReport;
  readonly randomState: {
    readonly before: readonly RandomStreamRecord[];
    readonly after: readonly RandomStreamRecord[];
  };
  readonly commands: readonly RunRecord[];
  readonly scheduledInputs: RecordList;
  readonly scheduleMutations: RecordList;
  readonly schedule: {
    readonly initial: readonly ScheduleRecord[];
    readonly remaining: readonly ScheduleRecord[];
    readonly nextDueAt: bigint | null;
  };
  readonly events: RecordList;
  readonly decisions: RecordList;
  readonly scriptedInputsUsed: readonly string[];
  readonly rules: {
    readonly evaluated: boolean;
    readonly rules: readonly { readonly id: string; readonly version: number }[];
    readonly evaluations: RecordList;
    readonly intents: RecordList;
    readonly trace: RecordList;
    /**
     * With rule execution on (the default): each firing, in execution order, with its ID, rule,
     * trigger, intent and disposition (`committed`, `refused` with its code, `suppressed` with its
     * reason, or `stored` when a kernel driver stored the command without running it). Absent when the scenario sets `rules: "off"`.
     */
    readonly firings?: RecordList;
    readonly cooldowns: readonly unknown[];
    /** Present only when the scenario sets `rules: "off"`: intents are recorded, never executed. */
    readonly disposition?: "recorded-not-executed";
  };
  readonly perception: RecordList;
  /** Present on runs whose plan asks at least one question. */
  readonly answers?: readonly ScenarioAnswer[];
  /**
   * Present only for a pack that declares cognitive actors: the perception, belief and relationship
   * policy versions, and each `direct` episode and belief revision settled after a kernel call, in order,
   * as `{ call, eventId, payloadHash, ...payload }`.
   */
  readonly cognition?: {
    readonly perceptionPolicy: string;
    readonly beliefPolicy: string;
    /** `off` when the policy turns learning off for the whole world or the scenario opts out. */
    readonly learning: "on" | "off";
    /** The relationship policy version. */
    readonly relationshipPolicy: string;
    readonly episodes: RecordList;
    readonly beliefs: RecordList;
    readonly consolidations?: RecordList;
    readonly accessibility?: RecordList;
    /**
     * Each relationship revision settled after a kernel call, in order, as
     * `{ call, eventId, payloadHash, ...payload }`: evidence revisions, then the call's decay.
     */
    readonly relationships: RecordList;
  };
  readonly eventCounts: Readonly<Record<string, number>>;
  readonly startStateHash: string;
  readonly finalState: WorldState;
  readonly finalStateHash: string;
  readonly replay: {
    readonly from: "post-seed-state";
    readonly eventCount: number;
    readonly replayedStateHash: string | null;
    readonly finalStateHash: string;
    readonly failure: string | null;
    readonly matches: boolean;
  };
  /**
   * Present only in a summarised run. Besides `subjects`, it carries `causes` (per acting object id,
   * `{ actorId, events: [{ type, count, first, last }] }`) and `resources` (per resource kind,
   * `{ kind, initial, causes: [{ type, quantity }] }`, quantities as bigints). `causes` credits an
   * event to its attribution's effective actor, its payload `actorId` and the world vocabulary's
   * declared actor, except where that is the object moved or given (containment, `location.changed`,
   * `resource.transferred`). `conservation` is the kernel's `resource.quantity-conservation@1` verdict over
   * the whole run, `{ check, violation }`, with the offending path or null.
   */
  readonly recording?: "summarised";
  readonly summary?: RunRecord;
}

/** Whether a declared equivalence holds between two runs, and over which fields it does not. */
export interface EquivalenceResult {
  readonly id: string;
  readonly left: string;
  readonly right: string;
  readonly fields: readonly EquivalenceField[];
  readonly eventTypes: readonly string[];
  readonly ignoreEventTypes: readonly string[];
  readonly ignoreStatePaths: readonly (readonly (string | number)[])[];
  readonly equivalent: boolean;
  readonly differences: readonly EquivalenceField[];
}

export interface PathAssertionResult {
  readonly id: string;
  readonly kind: "path";
  readonly run: string;
  readonly path: readonly PathSegment[];
  readonly operator: CompareOperator;
  readonly expected: unknown;
  readonly found: boolean;
  readonly observedKind: "missing" | "scalar" | "composite";
  readonly observed: unknown;
  readonly passed: boolean;
}

export interface EventCountAssertionResult {
  readonly id: string;
  readonly kind: "eventCount";
  readonly run: string;
  readonly eventType: string | null;
  readonly from: bigint | null;
  readonly to: bigint | null;
  readonly operator: CompareOperator;
  readonly expected: number;
  readonly observed: number;
  readonly passed: boolean;
}

export interface EquivalenceAssertionResult {
  readonly id: string;
  readonly kind: "equivalence";
  readonly equivalence: string;
  readonly expected: boolean;
  readonly observed: boolean;
  readonly passed: boolean;
}

export type AssertionResult =
  | PathAssertionResult
  | EventCountAssertionResult
  | EquivalenceAssertionResult;

export interface RegistryPair {
  readonly type: string;
  readonly version: number;
}

export interface BundleVersions {
  readonly simulator: string;
  readonly packEngine: string;
  readonly canonicalEncoding: string;
  readonly catchUpEngine: string;
  readonly audienceResolver: string;
  readonly randomContract: string;
  readonly randomAlgorithm: string;
  readonly behaviorPolicy: string | null;
  readonly scriptedCognition: number;
  readonly scenarioSchema: number;
  readonly genesisBundle: number;
}

export interface ScriptedInput {
  readonly scripted: true;
  readonly origin: "cognitive-seed";
  readonly ref: string;
  readonly entry: ScriptedCognitionEntry;
}

/**
 * The canonical scenario bundle. Top-level field names are closed and documented in
 * `docs/scenarios.md`; every value is canonical data (plain records, arrays, strings, safe integers,
 * bigints, booleans and null).
 */
export interface ScenarioBundle {
  readonly kind: typeof SCENARIO_BUNDLE_KIND;
  readonly version: typeof SCENARIO_BUNDLE_VERSION;
  readonly versions: BundleVersions;
  readonly pack: { readonly id: string; readonly version: string };
  readonly artifact: WorldPackArtifactRef;
  readonly kernel: {
    readonly commands: readonly RegistryPair[];
    readonly events: readonly RegistryPair[];
    readonly reducers: readonly RegistryPair[];
  };
  readonly prng: {
    readonly contract: string;
    readonly algorithm: string;
    readonly streams: readonly {
      readonly name: string;
      readonly algorithm: string;
      readonly algorithmVersion: number;
      readonly seed: string;
    }[];
  };
  readonly genesis: {
    readonly bundleHash: string;
    readonly initialStateHash: string;
    readonly finalStateHash: string;
    readonly seedProjection: GenesisBundle["seedProjection"];
    readonly counters: GenesisBundle["counters"];
    readonly world: GenesisBundle["world"];
  };
  readonly scenario: {
    readonly name: string;
    readonly hash: string;
    readonly document: ScenarioDocument;
  };
  readonly scriptedInputs: readonly ScriptedInput[];
  readonly runs: readonly ScenarioRun[];
  readonly equivalences: readonly EquivalenceResult[];
  readonly assertions: readonly AssertionResult[];
  readonly replayVerified: boolean;
  readonly bundleHash: string;
}

/** Every command, event and reducer the engine registers: a bundle's `kernel`. */
export function engineRegistry(): ScenarioBundle["kernel"] {
  const registry = worldRegistryIdentity();
  const pairs = (list: readonly (readonly [string, number])[]) =>
    list.map(([type, version]) => ({ type, version }));
  return {
    commands: pairs(registry.commands),
    events: pairs(registry.events),
    reducers: pairs(registry.reducers),
  };
}

/**
 * What a scenario's committed reference covers: the whole bundle without `kernel`, the engine's own
 * list, and without `bundleHash`, which covers that list. The list is committed once, in
 * `packages/simulator/engine-list.txt`.
 */
export function referencedBundle(
  bundle: ScenarioBundle,
): Omit<ScenarioBundle, "kernel" | "bundleHash"> {
  const { kernel: _kernel, bundleHash: _bundleHash, ...referenced } = bundle;
  return referenced;
}

/** One scripted cognition entry as the genesis state holds it. */
type ScriptedCognitionEntry = NonNullable<WorldState["scriptedCognition"]>["entries"][number];

export interface RunScenarioValue {
  readonly bundle: ScenarioBundle;
  readonly bytes: Uint8Array;
}

export type ScenarioResult =
  | { readonly ok: true; readonly value: RunScenarioValue }
  | { readonly ok: false; readonly error: ScenarioRefusalValue };
