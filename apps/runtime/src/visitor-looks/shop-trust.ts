import { DEFAULT_DEED_POLICY } from "@clockgrove/contracts";
import { perceptionPolicyOf, relationshipPolicyOf, type VisitorMap } from "@clockgrove/kernel";
import type { InstalledWorldResources } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";

export function shopTrust(
  policy: VisitorMap,
  resources: InstalledWorldResources,
  personaId: string,
) {
  const shops = policy.shops;
  if (!shops?.trustTerms?.length) return;
  const actors = [
    ...new Set([...shops.listings, ...(shops.playerOffers ?? [])].map((row) => row.actorId)),
  ];
  if (!actors.length) return;
  const installed = resources.resources.flatMap(({ kind, id, version, content, path }) =>
    kind === "policies" ? [{ id, version, value: decodeResource(content, path) }] : [],
  );
  return {
    request: { actors, personaId },
    rules: {
      policy: relationshipPolicyOf(installed, policy),
      deeds: perceptionPolicyOf(installed)?.deeds ?? DEFAULT_DEED_POLICY,
    },
  };
}
