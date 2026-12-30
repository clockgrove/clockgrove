import { seededPack } from "../../simulator/src/genesis.js";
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
  for (const { path } of seededPack(seed)!.policies) {
    const policy = decodeResource(source.resources[path]!, path);
    if (
      policy &&
      typeof policy === "object" &&
      "type" in policy &&
      policy.type === VISITOR_POLICY_TYPE
    )
      return { state: seed.bundle.state, policy: parseVisitorPolicy(policy) };
  }
  throw new Error("The pack needs a visitor policy.");
}
