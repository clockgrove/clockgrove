import { secretElementsOf } from "../../../apps/runtime/src/visitors.js";
import { behaviorPackOf, seededPack } from "../../simulator/src/genesis.js";
import {
  decodeResource,
  parseVisitorPolicy,
  VISITOR_POLICY_TYPE,
} from "../../world-pack-sdk/src/index.js";
import { seedPack } from "./play-world.js";

export async function visitorPack(directory: string) {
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
          ...(behavior?.ecology && { ecology: behavior.ecology }),
          ...(behavior?.lifecycle && { lifecycle: behavior.lifecycle }),
        },
      };
  }
  throw new Error("The pack needs a visitor policy.");
}
