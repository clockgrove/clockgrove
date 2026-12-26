import {
  decodeOpaqueId,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  remembersVisitorExit,
  type VisitorObserver,
  type VisitorSenses,
  visitorDark,
  visitorFact,
  visitorHandle,
  visitorInView,
  visitorItem,
  visitorItemsOf,
} from "@clockgrove/kernel";
import type { GameAction, GameAnswer, PrivateGameDefinition } from "./private-game.js";

type Look = Extract<GameAnswer["look"], { ok: true }>;
type Step = { exit: string; place: string };

export function visitedRooms(policy: PrivateGameDefinition["policy"]) {
  const rooms = new Map<SpaceId, { name: string; exits: Map<string, SpaceId> }>();
  function record(look: Look, dark: boolean, visitor: VisitorObserver) {
    const room = rooms.get(look.spaceId) ?? { name: look.name, exits: new Map<string, SpaceId>() };
    if (!dark) room.name = look.name;
    const source = policy.spaces.find(({ id }) => id === look.spaceId)!;
    for (const exit of source.exits) {
      // A lit exit shows even in the dark, and the kernel lets a visitor take it there.
      if (!dark || exit.lit || remembersVisitorExit(policy, visitor, source, exit))
        room.exits.set(exit.name, decodeOpaqueId(exit.to, "SpaceId"));
    }
    rooms.set(look.spaceId, room);
    const crossing = visitor.senses.crossings.at(-1);
    if (crossing?.spaceId === look.spaceId)
      rooms.get(crossing.fromSpaceId)?.exits.set(crossing.exit, look.spaceId);
  }

  function wayBack(from: SpaceId, place: string, occurrence?: number): Step[] | null {
    const matches = [...rooms].filter(([, room]) => room.name === place);
    if (occurrence === undefined && matches.length !== 1) return null;
    const destination = matches[(occurrence ?? 1) - 1]?.[0];
    if (!destination) return null;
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
      for (const [name, to] of rooms.get(id)?.exits ?? []) {
        const next = rooms.get(to);
        if (!next || to === from || via.has(to)) continue;
        via.set(to, { from: id, step: { exit: name, place: next.name } });
        queue.push(to);
      }
    }
    return null;
  }

  function exits(id: SpaceId) {
    return new Set(rooms.get(id)?.exits.keys());
  }
  /** The place an exit leads to, by the name it was last seen under, once the visitor has been. */
  function leadsTo(id: SpaceId, exit: string) {
    const to = rooms.get(id)?.exits.get(exit);
    return to === undefined ? undefined : rooms.get(to)?.name;
  }
  return { record, wayBack, exits, leadsTo };
}

export type SceneThing = {
  id: string;
  name: string;
  description: string;
  carried: boolean;
  lit?: boolean;
};

export function availableActions(...args: Parameters<typeof actionScene>) {
  return actionScene(...args).actions;
}

/**
 * The things a scene shows the visitor, each with the one handle that resolves to exactly it: its
 * public id, else the one the world issued. A thing with neither (`null`) is out of reach.
 */
export function sceneItems(
  look: Look,
  inventory: GameAnswer["inventory"],
  perceived: { has(id: string): boolean },
  policy: PrivateGameDefinition["policy"],
  state: PrivateGameDefinition["state"],
  visitor: { personaId: WorldPersonaId; senses: VisitorSenses },
  issued: (itemId: string) => string | null | undefined,
): {
  item: PrivateGameDefinition["policy"]["entities"][number];
  id: ObjectId;
  held: boolean;
  view: { name: string; description: string };
}[] {
  const carried = new Set<string>(inventory.map(({ id }) => id));
  const discovered = new Set<string>(visitor.senses.discoveries.map(({ objectId }) => objectId));
  // Within reach: what the kernel's one rule puts in view here (loose, or inside open containers
  // nobody else holds), and what the visitor carries. `state` leaves out others' holdings.
  const inView = visitorInView(policy, { state, possessions: [] }, visitor, look.spaceId);
  const local = new Set<string>(
    state.entities
      .filter(
        (entity) =>
          entity.spaceId === look.spaceId &&
          (!inView || inView.has(entity.objectId) || carried.has(entity.objectId)),
      )
      .map((entity) => entity.objectId),
  );
  const lit = !visitorDark(policy, look.spaceId, state, visitor.senses);
  return visitorItemsOf(policy, local).flatMap((item) => {
    const view = visitorItem(policy, visitor, item, lit);
    // In the light a group reads as one thing, unless this one was shown to the visitor.
    if (view && view.id !== visitorHandle(policy, item)) return [];
    if (!view || (!perceived.has(view.id) && !carried.has(view.id) && !discovered.has(item.id)))
      return [];
    const handle = issued(item.id);
    if (handle === null) return [];
    const id = decodeOpaqueId(handle ?? view.id, "ObjectId");
    return [{ item, id, held: carried.has(view.id), view }];
  });
}

export function actionScene(
  { look, inventory, outcome }: GameAnswer,
  exits: Set<string>,
  perceived: ReadonlyMap<string, string>,
  policy: PrivateGameDefinition["policy"],
  state: PrivateGameDefinition["state"],
  visitor: { personaId: WorldPersonaId; senses: VisitorSenses },
  /** The handle the world issued a thing whose public handle does not resolve to exactly it. */
  issued: (itemId: string) => string | null | undefined,
  protectedItems: boolean,
  decide: (action: GameAction) => { readonly ok: boolean; readonly code?: string },
) {
  const actions: GameAction[] = [];
  const things: SceneThing[] = [];
  if (!look.ok) return { actions, things };
  const won = outcome === "won";
  /** `authored`: also offer it when the world refuses it with a reason its author wrote. */
  function offer(action: GameAction, authored = false) {
    if (won) return;
    const verdict = decide(action);
    if (verdict.ok || (authored && verdict.code === "state-condition")) actions.push(action);
  }
  for (const exit of exits) offer({ kind: "move", exit });
  offer({ kind: "listen" }, true);
  offer({ kind: "touch" }, true);

  const items = sceneItems(look, inventory, perceived, policy, state, visitor, issued).map(
    (entry) => ({
      ...entry,
      // Light commands always use visitor resolution, even in worlds with no hidden items.
      target: protectedItems || entry.item.light ? entry.id : undefined,
    }),
  );
  for (const { item, id: objectId, held, target, view } of items) {
    things.push({
      id: objectId,
      name: view.name,
      description: view.description,
      carried: held,
      ...(item.light && { lit: visitor.senses.burning.some((id) => id === item.id) }),
    });
    offer({ kind: held ? "drop" : "pickup", objectId });
    const propulsion = policy.carrying && visitorFact(policy, item.id, "propulsion");
    if (
      propulsion === "pull" ||
      propulsion === "row" ||
      propulsion === "ride" ||
      propulsion === "drive"
    ) {
      offer({ kind: "board", objectId });
      offer({ kind: "disembark", objectId });
      for (const exit of exits) {
        offer({ kind: propulsion, objectId, exit });
        offer({ kind: "tip", objectId, exit });
      }
    }
    if (item.light && target) {
      offer({ kind: "light", target });
      offer({ kind: "extinguish", target });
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
  return { actions, things };
}
