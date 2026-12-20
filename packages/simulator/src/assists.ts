import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { type VisitorSenses, visitorDark, visitorItem } from "@clockgrove/kernel";
import type { GameAction, GameAnswer, PrivateGameDefinition } from "./private-game.js";

type Look = Extract<GameAnswer["look"], { ok: true }>;
type Step = { exit: string; place: string };

export function visitedRooms() {
  const rooms = new Map<SpaceId, Pick<Look, "name" | "exits">>();
  function record(look: Look) {
    rooms.set(look.spaceId, {
      name: look.name,
      exits: look.exits.map((exit) => ({ ...exit })),
    });
  }

  function wayBack(from: SpaceId, place: string): Step[] | null {
    const matches = [...rooms].filter(([, room]) => room.name === place);
    if (matches.length !== 1) return null;
    const destination = matches[0]![0];
    const queue = [from];
    const via = new Map<SpaceId, { from: SpaceId; step: Step }>();
    for (const id of queue) {
      if (id === destination) {
        const path: Step[] = [];
        for (let at = id; at !== from; ) {
          const edge = via.get(at)!;
          path.push(edge.step);
          at = edge.from;
        }
        return path.reverse();
      }
      for (const { name, to } of rooms.get(id)?.exits ?? []) {
        const next = rooms.get(to);
        if (!next || to === from || via.has(to)) continue;
        via.set(to, { from: id, step: { exit: name, place: next.name } });
        queue.push(to);
      }
    }
    return null;
  }

  function exits(id: SpaceId, senses: VisitorSenses) {
    const names = new Set(rooms.get(id)?.exits.map(({ name }) => name));
    for (const crossing of senses.crossings) {
      if (crossing.fromSpaceId === id) names.add(crossing.exit);
    }
    return names;
  }
  return { record, wayBack, exits };
}

export function availableActions(
  { look, inventory, outcome }: GameAnswer,
  exits: Set<string>,
  perceived: ReadonlyMap<string, string>,
  policy: PrivateGameDefinition["policy"],
  state: PrivateGameDefinition["state"],
  visitor: { personaId: WorldPersonaId; senses: VisitorSenses },
  accepts: (action: GameAction) => boolean,
) {
  const actions: GameAction[] = [];
  if (!look.ok || outcome === "won") return actions;
  function offer(action: GameAction) {
    if (accepts(action)) actions.push(action);
  }
  for (const exit of exits) offer({ kind: "move", exit });
  offer({ kind: "listen" });
  offer({ kind: "touch" });

  const carried = new Set(inventory);
  const discovered = new Set<string>(visitor.senses.discoveries.map(({ objectId }) => objectId));
  const local = new Set<string>(
    state.entities
      .filter((entity) => entity.spaceId === look.spaceId)
      .map((entity) => entity.objectId),
  );
  const lit = !visitorDark(policy, look.spaceId, state, visitor.senses);
  const items = policy.entities.flatMap((item) => {
    if (!local.has(item.id) || (lit && item.group)) return [];
    const view = visitorItem(policy, visitor, item, lit);
    if (!view || (!perceived.has(view.id) && !carried.has(view.id) && !discovered.has(item.id)))
      return [];
    return [{ item, id: view.id }];
  });
  for (const { item, id: objectId } of items) {
    const held = carried.has(objectId);
    offer({ kind: held ? "drop" : "pickup", objectId });
    if (item.light) {
      offer({ kind: "light", target: objectId });
      offer({ kind: "extinguish", target: objectId });
    }
    if (held) {
      for (const { id: containerId } of items)
        if (containerId !== objectId) offer({ kind: "put", objectId, containerId });
    }
    for (const use of item.toolUses ?? []) {
      for (const { item: target, id: targetId } of items) {
        if (target.visitorUses?.includes(use))
          offer({ kind: "use", toolId: objectId, targetId, use });
      }
    }
  }
  return actions;
}
