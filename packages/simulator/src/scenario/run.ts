import { DISCLOSURE_POLICY_TYPE, decodeDisclosurePolicy } from "@clockgrove/contracts";
import { SCRIPTED_COGNITION_VERSION } from "@clockgrove/domain";
import {
  BeliefPolicyError,
  beliefPolicyOf,
  CANONICAL_ENCODING_VERSION,
  CATCH_UP_ENGINE_VERSION,
  canonicalBytes,
  consolidationPolicyOf,
  perceptionPolicyOf,
  RANDOM_ALGORITHM,
  RANDOM_CONTRACT_VERSION,
  RESOLVER_VERSION,
  RelationshipPolicyError,
  relationshipPolicyOf,
  worldRegistryIdentity,
} from "@clockgrove/kernel";
import {
  decodeResource,
  validateWorldPack,
  WORLD_PACK_ENGINE_VERSION,
  type WorldPackArtifactRef,
} from "@clockgrove/world-pack-sdk";
import { SIMULATOR_VERSION } from "../constants.js";
import {
  behaviorPackOf,
  createSimulatorPackPorts,
  type SimulatorPorts,
  seedGenesis,
} from "../genesis.js";
import {
  SCENARIO_BUNDLE_KIND,
  SCENARIO_BUNDLE_VERSION,
  type ScenarioBundle,
  type ScenarioResult,
  type ScenarioRun,
} from "./bundle.js";
import { evaluateAssertion, evaluateEquivalence } from "./compare.js";
import { decodeScenario, MAIN_RUN, SCENARIO_SCHEMA_VERSION } from "./document.js";
import {
  executePlan,
  type PlanContext,
  SCENARIO_RULE_TREE_BUDGET,
  type ScenarioKernelDriver,
} from "./engine.js";
import { deepFreeze, isOneOf, isRecord, plain, refuse, ScenarioRefusal } from "./support.js";

const INPUT_FIELDS = ["artifact", "source", "scenario"] as const;

/**
 * The simulator ports, plus an optional kernel driver per run (main and each variant, by name). The
 * driver is for harnesses that run the same plans elsewhere; the pure kernel runs without one.
 */
export interface ScenarioPorts extends SimulatorPorts {
  readonly driver?: (run: string) => ScenarioKernelDriver;
  /** Native parity can replay split advances as independently submitted public commands. */
  readonly advanceReadBoundary?: PlanContext["advanceReadBoundary"];
  /** Optional read-only observation for comparing compact runs against an external ledger. */
  readonly onRelationshipRevision?: PlanContext["onRelationshipRevision"];
  readonly onLearningRecord?: PlanContext["onLearningRecord"];
  readonly onCognitiveRecord?: PlanContext["onCognitiveRecord"];
  readonly onConsolidationInvocation?: PlanContext["onConsolidationInvocation"];
  /**
   * For a replay, the belief-policy version the replayed journal recorded: `null` for one recorded
   * before #485, which replays with learning off, as does `"none"`, the version such a learning-off
   * replay records (`cognition.beliefPolicy`). A live run leaves it out.
   */
  readonly recordedBeliefPolicy?: string | null;
  /**
   * Internal, for tests at the bound: the commands one reaction tree may run before its further
   * firings are recorded `suppressed: budget`. Not a pack or scenario setting; it defaults to
   * `RULE_MAX_FIRINGS` (`SCENARIO_RULE_TREE_BUDGET`) and may only lower it.
   */
  readonly ruleTreeBudget?: number;
}

function readInput(input: unknown): { artifact: unknown; source: unknown; scenario: unknown } {
  if (!isRecord(input)) return refuse("MALFORMED_INPUT", "input", "input must be a record");
  for (const key of Object.keys(input))
    if (!isOneOf(INPUT_FIELDS, key)) refuse("UNKNOWN_FIELD", `input.${key}`, "unknown input field");
  for (const key of INPUT_FIELDS)
    if (!Object.hasOwn(input, key)) refuse("MISSING_FIELD", `input.${key}`, `${key} is required`);
  return { artifact: input.artifact, source: input.source, scenario: input.scenario };
}

/**
 * Runs a declarative scenario against a built pack artifact and returns the canonical, hashed scenario
 * bundle. Malformed input resolves to a `{ code, path, message }` refusal; `seedGenesis` refusals pass
 * through unchanged; an internal defect rejects with the original error and is never a refusal.
 */
export async function runScenario(input: unknown, ports: ScenarioPorts): Promise<ScenarioResult> {
  /** Records an exception thrown by the caller's sha256 port, which `seedGenesis` would hide as a refusal. */
  const trap: { failed: boolean; error: unknown } = { failed: false, error: undefined };
  try {
    if (!isRecord(ports) || typeof ports.sha256 !== "function")
      refuse("MALFORMED_INPUT", "ports", "ports must provide sha256");
    if (ports.driver !== undefined && typeof ports.driver !== "function")
      refuse("MALFORMED_INPUT", "ports.driver", "ports.driver must be a function");
    if (
      ports.onRelationshipRevision !== undefined &&
      typeof ports.onRelationshipRevision !== "function"
    )
      refuse(
        "MALFORMED_INPUT",
        "ports.onRelationshipRevision",
        "ports.onRelationshipRevision must be a function",
      );
    if (ports.onLearningRecord !== undefined && typeof ports.onLearningRecord !== "function")
      refuse(
        "MALFORMED_INPUT",
        "ports.onLearningRecord",
        "ports.onLearningRecord must be a function",
      );
    for (const field of ["onCognitiveRecord", "onConsolidationInvocation"] as const) {
      if (ports[field] !== undefined && typeof ports[field] !== "function")
        refuse("MALFORMED_INPUT", `ports.${field}`, `ports.${field} must be a function`);
    }
    const boundary = ports.advanceReadBoundary;
    if (boundary !== undefined && boundary !== "authored" && boundary !== "public-command")
      refuse("MALFORMED_INPUT", "ports.advanceReadBoundary", "expected authored or public-command");
    const treeBudget = ports.ruleTreeBudget;
    if (
      treeBudget !== undefined &&
      (!Number.isSafeInteger(treeBudget) ||
        treeBudget < 1 ||
        treeBudget > SCENARIO_RULE_TREE_BUDGET)
    )
      refuse(
        "MALFORMED_INPUT",
        "ports.ruleTreeBudget",
        `ports.ruleTreeBudget must be an integer from 1 to ${SCENARIO_RULE_TREE_BUDGET}`,
      );
    const recorded = ports.recordedBeliefPolicy;
    if (recorded !== undefined && recorded !== null && typeof recorded !== "string")
      refuse(
        "MALFORMED_INPUT",
        "ports.recordedBeliefPolicy",
        "ports.recordedBeliefPolicy must be a policy version or null",
      );
    const sha256 = async (bytes: Uint8Array): Promise<string> => {
      try {
        return await ports.sha256(bytes);
      } catch (error) {
        trap.failed = true;
        trap.error = error;
        throw error;
      }
    };
    const wrapped: SimulatorPorts = {
      sha256,
      ...(ports.packLimits === undefined ? {} : { packLimits: ports.packLimits }),
    };

    const { artifact: suppliedArtifact, source, scenario: rawScenario } = readInput(input);
    const scenario = decodeScenario(rawScenario);
    if (
      isRecord(suppliedArtifact) &&
      typeof suppliedArtifact.packId === "string" &&
      typeof suppliedArtifact.version === "string" &&
      (suppliedArtifact.packId !== scenario.pack.id ||
        suppliedArtifact.version !== scenario.pack.version)
    )
      refuse(
        "PACK_MISMATCH",
        "scenario.pack",
        "the scenario names a different pack than the artifact",
      );

    const seeded = await seedGenesis({ artifact: suppliedArtifact, source }, wrapped);
    if (!seeded.ok) {
      if (trap.failed) throw trap.error;
      // seedGenesis flags a caught exception that is not a refusal. The input shape was already checked
      // above, so it is an internal defect, which must not look like a refusal.
      if (seeded.defect === true) throw new Error("seeding failed with an internal defect");
      return { ok: false, error: seeded.error };
    }
    const seed = seeded.value.bundle;
    if (
      seed.artifact.packId !== scenario.pack.id ||
      seed.artifact.version !== scenario.pack.version
    )
      refuse(
        "PACK_MISMATCH",
        "scenario.pack",
        "the scenario names a different pack than the artifact",
      );

    const validated = await validateWorldPack(source, createSimulatorPackPorts(wrapped));
    if (!validated.ok) {
      if (trap.failed) throw trap.error;
      return { ok: false, error: validated.error };
    }
    const pack = validated.value;
    const policy = pack.behaviorPolicy;
    if (
      policy === null &&
      (scenario.steps.length > 0 || scenario.variants.some((v) => v.steps.length > 0))
    )
      refuse(
        "MISSING_BEHAVIOR_POLICY",
        "scenario.steps",
        "steps need a pack with a behaviour policy",
      );

    const artifact: WorldPackArtifactRef = seed.artifact;
    const behaviorPack = behaviorPackOf(pack, artifact);

    // A pack that declares cognitive actors (its perception policy) settles their cognition after
    // each kernel call, under its belief policy or the engine's default (docs/scenarios.md).
    const resources = (source as { readonly resources: Readonly<Record<string, Uint8Array>> })
      .resources;
    const installed = pack.policies.map((entry) => ({
      id: entry.id,
      version: entry.version,
      value: decodeResource(resources[entry.path] as Uint8Array, entry.path),
    }));
    const perception = perceptionPolicyOf(installed);
    const disclosure = installed.find(
      ({ value }) => isRecord(value) && value.type === DISCLOSURE_POLICY_TYPE,
    );
    // A scenario that opts out keeps its actors' perceptions and episodes but turns learning off.
    let belief: ReturnType<typeof beliefPolicyOf>;
    try {
      belief = beliefPolicyOf(installed, recorded);
    } catch (error) {
      if (!(error instanceof BeliefPolicyError)) throw error;
      // Only a recorded version the world does not resolve to is the port's; a pack's own policy
      // errors (two policies, a malformed one) keep their own path.
      refuse(
        "MALFORMED_INPUT",
        error.path === "recordedVersion"
          ? "ports.recordedBeliefPolicy"
          : `pack.policies.${error.path}`,
        error.message,
      );
    }
    let relationship: ReturnType<typeof relationshipPolicyOf>;
    try {
      relationship = relationshipPolicyOf(installed);
    } catch (error) {
      if (!(error instanceof RelationshipPolicyError)) throw error;
      refuse("MALFORMED_INPUT", `pack.policies.${error.path}`, error.message);
    }
    const cognition =
      perception === undefined
        ? null
        : {
            perception,
            belief: scenario.learning === "off" ? { ...belief, learning: false } : belief,
            relationship,
            consolidation:
              scenario.consolidation === "off" ? null : consolidationPolicyOf(installed),
          };

    const driver = ports.driver;
    const context = {
      scenario,
      pack,
      seed,
      behaviorPack,
      sha256,
      cognition,
      ...(disclosure === undefined ? {} : { disclosure: decodeDisclosurePolicy(disclosure.value) }),
      ...(driver === undefined ? {} : { driver }),
      ...(boundary === undefined ? {} : { advanceReadBoundary: boundary }),
      ...(ports.onRelationshipRevision === undefined
        ? {}
        : { onRelationshipRevision: ports.onRelationshipRevision }),
      ...(ports.onLearningRecord === undefined ? {} : { onLearningRecord: ports.onLearningRecord }),
      ...(ports.onCognitiveRecord === undefined
        ? {}
        : { onCognitiveRecord: ports.onCognitiveRecord }),
      ...(ports.onConsolidationInvocation === undefined
        ? {}
        : { onConsolidationInvocation: ports.onConsolidationInvocation }),
      ...(treeBudget === undefined ? {} : { ruleTreeBudget: treeBudget }),
    };
    const plans = [
      { name: MAIN_RUN, path: "scenario.steps", steps: scenario.steps },
      ...scenario.variants.map((variant, index) => ({
        name: variant.name,
        path: `scenario.variants[${index}].steps`,
        steps: variant.steps,
      })),
    ];
    const runs = new Map<string, ScenarioRun>();
    for (const plan of plans)
      runs.set(plan.name, await executePlan(context, plan.name, plan.path, plan.steps));

    const equivalences = scenario.equivalences.map((declared) =>
      evaluateEquivalence(declared, runs),
    );
    const byId = new Map(equivalences.map((entry) => [entry.id, entry]));
    const assertions = scenario.assertions.map((assertion) =>
      evaluateAssertion(assertion, runs, byId),
    );

    const registry = worldRegistryIdentity();
    const pairs = (list: readonly (readonly [string, number])[]) =>
      list.map(([type, version]) => ({ type, version }));
    const scenarioHash = await sha256(canonicalBytes(scenario));
    const runList = plans.map((plan) => {
      const run = runs.get(plan.name);
      if (run === undefined) throw new TypeError(`plan ${plan.name} recorded no run`);
      return run;
    });

    const withoutHash: Omit<ScenarioBundle, "bundleHash"> = plain({
      kind: SCENARIO_BUNDLE_KIND,
      version: SCENARIO_BUNDLE_VERSION,
      versions: {
        simulator: SIMULATOR_VERSION,
        packEngine: WORLD_PACK_ENGINE_VERSION,
        canonicalEncoding: CANONICAL_ENCODING_VERSION,
        catchUpEngine: CATCH_UP_ENGINE_VERSION,
        audienceResolver: RESOLVER_VERSION,
        randomContract: RANDOM_CONTRACT_VERSION,
        randomAlgorithm: RANDOM_ALGORITHM,
        behaviorPolicy: policy === null ? null : policy.version,
        scriptedCognition: SCRIPTED_COGNITION_VERSION,
        scenarioSchema: SCENARIO_SCHEMA_VERSION,
        genesisBundle: seed.version,
      },
      pack: { id: pack.id, version: pack.version },
      artifact: { ...artifact },
      kernel: {
        commands: pairs(registry.commands),
        events: pairs(registry.events),
        reducers: pairs(registry.reducers),
      },
      prng: {
        contract: RANDOM_CONTRACT_VERSION,
        algorithm: RANDOM_ALGORITHM,
        streams: pack.randomStreams.map((stream) => ({
          name: stream.name,
          algorithm: stream.algorithm,
          algorithmVersion: stream.algorithmVersion,
          seed: stream.seed,
        })),
      },
      genesis: {
        bundleHash: seed.bundleHash,
        initialStateHash: seed.initialStateHash,
        finalStateHash: seed.finalStateHash,
        seedProjection: seed.seedProjection,
        counters: seed.counters,
        world: seed.world,
      },
      scenario: { name: scenario.name, hash: scenarioHash, document: scenario },
      scriptedInputs: (seed.state.scriptedCognition?.entries ?? []).map((entry) => ({
        scripted: true as const,
        origin: "cognitive-seed" as const,
        ref: entry.ref,
        entry,
      })),
      runs: runList,
      equivalences,
      assertions,
      replayVerified: runList.every((run) => run.replay.matches),
    });
    const bundleHash = await sha256(canonicalBytes(withoutHash));
    const bundle: ScenarioBundle = deepFreeze({ ...withoutHash, bundleHash });
    return { ok: true, value: Object.freeze({ bundle, bytes: canonicalBytes(bundle) }) };
  } catch (error) {
    if (error instanceof ScenarioRefusal && !trap.failed)
      return { ok: false, error: { code: error.code, path: error.path, message: error.message } };
    throw error;
  }
}
