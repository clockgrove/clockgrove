import { AuthorizationRefusedError, type InstalledVisitorPolicy } from "@clockgrove/application";
import type { BringingPolicy, MediaKind } from "@clockgrove/contracts";
import type { InstalledWorldResources } from "@clockgrove/persistence";
import {
  decodeResource,
  parseVisitorPolicy,
  type SpaceEntry,
  VISITOR_POLICY_TYPE,
} from "@clockgrove/world-pack-sdk";

export const VISITOR_DENIED = "You do not have permission to visit this world.";

export function visitorPolicyOf(policies: readonly unknown[]) {
  const policy = policies.find(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      "type" in value &&
      value.type === VISITOR_POLICY_TYPE,
  );
  return policy === undefined ? undefined : parseVisitorPolicy(policy);
}

/** The media kinds the world's visitor policy allows; none without a policy or a declaration. */
export function allowedMediaOf(policies: readonly unknown[]): readonly MediaKind[] {
  return visitorPolicyOf(policies)?.allowedMedia ?? [];
}

/** The media kinds the world's visitor policy grants a shared-space guest; none unless it says so. */
export function guestMediaOf(policies: readonly unknown[]): readonly MediaKind[] {
  return visitorPolicyOf(policies)?.guestMedia ?? [];
}

/** What the world's visitor policy lets visitors bring; undefined when it declares nothing. */
export function bringingOf(policies: readonly unknown[]): BringingPolicy | undefined {
  return visitorPolicyOf(policies)?.bringing;
}

export function installedVisitors(installed: InstalledWorldResources): InstalledVisitorPolicy {
  for (const resource of installed.resources) {
    if (resource.kind !== "policies") continue;
    const policy = visitorPolicyOf([decodeResource(resource.content, resource.path)]);
    if (policy)
      return {
        contentHash: installed.contentHash,
        policy,
        spaceDefinitions: installed.resources
          .filter(({ kind }) => kind === "spaces")
          .map(({ content, path, id, version }) => {
            // Installed resources have passed pack validation. A root omits parent on disk.
            const { frame, parent } = decodeResource(content, path) as Pick<
              SpaceEntry,
              "frame" | "parent"
            >;
            return { id, version, frame, parent: parent ?? null };
          }),
      };
  }
  throw new AuthorizationRefusedError(VISITOR_DENIED);
}

/** Ordinary maps need no private history read. */
export function usesVisitorSenses(policy: InstalledVisitorPolicy["policy"]): boolean {
  return Boolean(
    policy.standingSounds?.length ||
      policy.spaces.some((room) => room.dark) ||
      policy.entities.some((item) => item.light || item.discoverBy || item.group),
  );
}

export function visitorPlaces(
  policy: InstalledVisitorPolicy["policy"],
  route: ReadonlyMap<string, ReadonlySet<string>>,
  isDark: (spaceId: string) => boolean,
) {
  const rooms = new Map(
    policy.spaces.filter((room) => room.denyEntry === undefined).map((room) => [room.id, room]),
  );
  return Array.from(route).flatMap(([spaceId, taken]) => {
    const room = rooms.get(spaceId);
    if (!room) return [];
    if (isDark(spaceId)) return [{ spaceId, name: "Darkness", exits: [] }];
    return [
      {
        spaceId,
        name: room.name,
        exits: room.exits.map(({ name, to }) => ({
          name,
          taken: taken.has(name),
          ...(route.has(to) && rooms.has(to) ? { to } : {}),
        })),
      },
    ];
  });
}
