import type { Json } from "./lamp-hall.js";
/** Replace the section hall with a hub and rooms linked to it by ordinary exits. */
export function errandRooms(
  docs: Record<string, unknown>,
  manifest: Json,
  rooms: string[],
  home?: { actorId: string; room: string },
): Json {
  const room = docs["spaces/hall.json"] as Json;
  delete docs["spaces/hall.json"];
  manifest.spaces = [];
  const spaces = rooms.map((id) => {
    const frameId = "frame-" + id;
    const path = "spaces/" + id + ".json";
    docs[path] = {
      ...room,
      id,
      frame: { ...room.frame, frameId },
      regions: [{ ...room.regions[0], frameId, regionId: "floor-" + id }],
    };
    manifest.spaces.push({ id, path, version: 1 });
    const exits = (id === rooms[0] ? rooms.slice(1) : rooms.slice(0, 1)).map((to) => ({
      name: to.split(".").at(-1),
      to,
    }));
    return { id, name: id, description: id, exits };
  });
  const path = "policies/visitors.json";
  manifest.policies.push({ id: "sec.visitors", path, version: 1 });
  const visitors = {
    type: "clockgrove.visitor-policy",
    schemaVersion: 1,
    bodies: [{ id: "visitor" }],
    entrySpaceId: rooms[0],
    spaces,
    livingOnly: true,
    carrying: true,
    entities: manifest.actors.map(({ id }: Json) => ({
      id,
      name: id,
      description: id,
      ...(id === home?.actorId && { manner: { home: home?.room } }),
    })),
    mobility: {
      archetypes: [],
      acceptsGifts: [],
      bindings: [
        {
          policyId: "carry",
          policyVersion: "1",
          scopeType: "world",
          scopeId: manifest.id,
          rules: { crossSpace: "allow" },
        },
      ],
    },
  };
  docs[path] = visitors;
  return visitors;
}
