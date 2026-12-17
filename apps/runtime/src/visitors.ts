import { AuthorizationRefusedError, type InstalledVisitorPolicy } from "@clockgrove/application";
import type { WorldState } from "@clockgrove/domain";
import { type VisitorSenses, visitorDark } from "@clockgrove/kernel";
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

export function visitorPlaces(
  policy: InstalledVisitorPolicy["policy"],
  route: ReadonlyMap<string, ReadonlySet<string>>,
  state: WorldState,
  senses?: VisitorSenses,
) {
  const rooms = new Map(
    policy.spaces.filter((room) => room.denyEntry === undefined).map((room) => [room.id, room]),
  );
  return Array.from(route).flatMap(([spaceId, taken]) => {
    const room = rooms.get(spaceId);
    if (!room) return [];
    if (visitorDark(policy, spaceId, state, senses))
      return [{ spaceId, name: "Darkness", exits: [] }];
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
