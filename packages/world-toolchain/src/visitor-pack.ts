import type { WorldBehaviorPolicy, WorldState } from "../../domain/src/index.js";
import type { CarryingMap } from "../../kernel/src/visitor/loads.js";
import { secretElementsOf } from "../../kernel/src/visitor/loads.js";
import { behaviorPackOf, seededPack } from "../../simulator/src/genesis.js";
import {
  decodeResource,
  parseVisitorPolicy,
  VISITOR_POLICY_TYPE,
} from "../../world-pack-sdk/src/index.js";
import { seedPack } from "./play-world.js";

export async function visitorPack(directory: string) {
  const visitor = await findVisitorPack(directory);
  if (!visitor) throw new Error("The pack needs a visitor policy.");
  return visitor;
}

export async function findVisitorPack(directory: string): Promise<
  | {
      state: WorldState;
      environment: WorldBehaviorPolicy["environment"];
      policy: ReturnType<typeof parseVisitorPolicy> &
        CarryingMap &
        Pick<WorldBehaviorPolicy, "ecology" | "lifecycle" | "plots" | "utility"> & {
          growthPolicy?: WorldBehaviorPolicy;
        };
    }
  | undefined
> {
  const result = await seedPack(directory);
  if (!result.ok) throw new Error(result.error.message);
  const { source, seed } = result;
  const pack = seededPack(seed)!;
  const behavior = behaviorPackOf(pack, seed.bundle.artifact)?.policy;
  for (const { path } of pack.policies) {
    const policy = decodeResource(source.resources[path]!, path);
    if (
      policy &&
      typeof policy === "object" &&
      "type" in policy &&
      policy.type === VISITOR_POLICY_TYPE
    )
      return {
        state: seed.bundle.state,
        environment: behavior?.environment,
        policy: {
          ...parseVisitorPolicy(policy),
          ...(pack.facts && { facts: pack.facts, secretElements: secretElementsOf(pack.facts) }),
          ...(behavior?.amounts && { amounts: behavior.amounts }),
          ...(behavior?.ownership && { ownership: behavior.ownership }),
          ...(behavior?.ecology && {
            ecology: behavior.ecology,
            growthPolicy: behavior,
          }),
          ...(behavior?.utility && { utility: behavior.utility }),
          ...(behavior?.plots && { plots: behavior.plots }),
          ...(behavior?.lifecycle && { lifecycle: behavior.lifecycle }),
        },
      };
  }
  return undefined;
}
