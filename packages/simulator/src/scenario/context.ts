import { DISCLOSURE_POLICY_TYPE, decodeDisclosurePolicy } from "@clockgrove/contracts";
import {
  BeliefPolicyError,
  beliefPolicyOf,
  consolidationPolicyOf,
  perceptionPolicyOf,
  RelationshipPolicyError,
  relationshipPolicyOf,
} from "@clockgrove/kernel";
import {
  decodeResource,
  parseVisitorPolicy,
  type ValidatedWorldPack,
  VISITOR_POLICY_TYPE,
} from "@clockgrove/world-pack-sdk";
import { behaviorPackOf, type GenesisBundle } from "../genesis.js";
import type { ScenarioDocument } from "./document.js";
import type { PlanContext, Sha256 } from "./engine.js";
import { isRecord, refuse } from "./support.js";

/** Shared pack policy resolution for batch and incremental execution. */
export function scenarioContext(
  source: unknown,
  pack: ValidatedWorldPack,
  seed: GenesisBundle,
  scenario: ScenarioDocument,
  sha256: Sha256,
  recordedBeliefPolicy?: string | null,
): PlanContext {
  const behaviorPack = behaviorPackOf(pack, seed.artifact);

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
  const visitors = installed.find(
    ({ value }) => isRecord(value) && value.type === VISITOR_POLICY_TYPE,
  )?.value;
  const disclosure = installed.find(
    ({ value }) => isRecord(value) && value.type === DISCLOSURE_POLICY_TYPE,
  );
  // A scenario that opts out keeps its actors' perceptions and episodes but turns learning off.
  let belief: ReturnType<typeof beliefPolicyOf>;
  try {
    belief = beliefPolicyOf(installed, recordedBeliefPolicy);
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
  const visitorPolicy = visitors === undefined ? undefined : parseVisitorPolicy(visitors);
  let relationship: ReturnType<typeof relationshipPolicyOf>;
  try {
    relationship = relationshipPolicyOf(installed, visitorPolicy);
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
          consolidation: scenario.consolidation === "off" ? null : consolidationPolicyOf(installed),
        };

  return {
    scenario,
    pack,
    seed,
    behaviorPack,
    sha256,
    cognition,
    ...(behaviorPack?.policy.shops?.trustTerms?.length &&
      !cognition && { dealPolicy: relationship }),
    ...(visitorPolicy === undefined
      ? {}
      : {
          visitorMap: {
            ...visitorPolicy,
            ...(pack.facts && { facts: pack.facts }),
            spaceDefinitions: pack.spaces,
          },
        }),
    ...(disclosure === undefined ? {} : { disclosure: decodeDisclosurePolicy(disclosure.value) }),
  };
}
