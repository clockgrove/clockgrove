import {
  validateWorldBehaviorPack,
  type WorldBehaviorPack,
  withResourcePerception,
} from "@clockgrove/domain";
import { PERCEPTION_POLICY_TYPE } from "@clockgrove/kernel";

/** The installed pack's behavior for a world. Read before the transaction begins. */
/** Reconstruct the same immutable installed pack for a world command or a proposed stock debit. */
export function installedWorldBehaviorPack(
  installed: {
    packId: string;
    packVersion: string;
    contentHash: string;
    resources: readonly { kind: string; id: string; version: number }[];
  },
  policies: readonly unknown[],
): WorldBehaviorPack {
  const decoded = policies.find(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      "type" in value &&
      value.type === "clockgrove.world-behavior-policy",
  );
  if (typeof decoded !== "object" || decoded === null || !("policy" in decoded))
    throw new Error("installed behavior policy absent");
  const pack = {
    schemaVersion: 1,
    packId: installed.packId,
    packVersion: installed.packVersion,
    contentHash: installed.contentHash,
    archetypes: installed.resources
      .filter((resource) => resource.kind === "archetypes")
      .map((resource) => `${resource.id}@${resource.version}`),
    policy: withResourcePerception(
      decoded.policy as WorldBehaviorPack["policy"],
      policies.find(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          "type" in item &&
          item.type === PERCEPTION_POLICY_TYPE,
      ),
    ),
  } as WorldBehaviorPack;
  validateWorldBehaviorPack(pack);
  return pack;
}
