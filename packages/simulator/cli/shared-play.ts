import { canonicalSerialize, visitorHandle } from "@clockgrove/kernel";
import {
  type createPrivateGameWorld,
  type GameAction,
  type GameIssuer,
  type PrivateGameDefinition,
  SCENARIO_LIMITS,
} from "../src/index.js";
import { holderOf } from "../src/private-game.js";
import { helpKey } from "../src/private-game-together.js";
import { actions, daysKey, sensesKey } from "../src/walkthrough.js";
import { failed, succeed } from "./envelope.js";

type Play = ReturnType<ReturnType<typeof createPrivateGameWorld>["sharedPlay"]>;
type Shared = ReturnType<Play["initial"]>;
type Step =
  | { visitor: string; action: GameAction }
  | { visitor: string; join: true }
  | { visitor: string; leave: true }
  | { visitor: string; start: true };

interface Node {
  position: Shared;
  turns: number;
  order: number;
  from?: { node: Node; step: Step };
  /** Positions one action of a present visitor away. */
  previous: Node[];
  /** Positions one action of a present visitor on. */
  next: Node[];
  remaining: number;
  expanded: boolean;
}

/**
 * Whether, from every position several visitors reach by acting in any order, joining at the entry
 * and leaving at any point, the visitors who remain can still win by acting alone. Undefined when
 * the positions pass `limit`.
 */
export function checkSharedPlay(
  world: ReturnType<typeof createPrivateGameWorld>,
  issuer: GameIssuer,
  policy: PrivateGameDefinition["policy"],
  walkthrough: GameAction[],
  limit: number,
) {
  const maximum = policy.game?.visitors?.maximum ?? 1;
  const play = world.sharedPlay(issuer);
  const senses = sensesKey(policy);
  // A persona a mobility binding names acts under its own rules, so it keeps its identity and
  // may be any visitor; the others are interchangeable.
  const named = [
    ...new Set(
      (policy.mobility?.bindings ?? []).flatMap(({ scopeType, scopeId }) =>
        scopeType === "persona" ? [scopeId] : [],
      ),
    ),
  ];
  const names: string[] = [];
  for (let index = 1; names.length < maximum; index++)
    if (!named.includes(`guest-${index}`)) names.push(`guest-${index}`);
  const identity = (guest: string) => (named.includes(guest) ? guest : null);
  // Turns share unchanged entities, so each is serialized once.
  const entities = new WeakMap<object, string>();
  const entityKey = (entity: object) => {
    let found = entities.get(entity);
    if (found === undefined) entities.set(entity, (found = canonicalSerialize(entity)));
    return found;
  };
  // Other visitors' names cannot change a turn, so positions that differ only by who is who are one.
  // Past the entities and loose holdings, a key holds only strings, string arrays, null and integers
  // in a fixed shape, where plain JSON tells apart exactly what the canonical form does.
  const key = ({ turn, guests }: Shared) => {
    const loose = turn.possessions.flatMap((held) =>
      held.holder.kind === "persona" ? [] : [entityKey(held)],
    );
    // Who last carried each thing decides whether it can be called back: a present visitor, or
    // one who has left. A thing lying just as the game began gains nothing from a recall.
    const carried = [...(turn.carried ?? [])].filter(([objectId]) => {
      const now = turn.state.entities.find((entity) => entity.objectId === objectId);
      return !now || entityKey(now) !== seeds.get(objectId);
    });
    const lastCarried = (guest: string) =>
      carried.flatMap(([objectId, by]) => (by === guest ? [objectId] : [])).sort();
    const visitors = guests.map((guest) =>
      JSON.stringify([
        identity(guest),
        lastCarried(guest),
        turn.places.get(guest)!,
        turn.possessions
          .flatMap(({ objectId, holder }) =>
            holder.kind === "persona" && holder.personaId === guest ? [objectId] : [],
          )
          .sort(),
        senses.of(turn.senses, guest),
        (turn.knows.get(holderOf({ guestId: guest })) ?? []).map(({ id }) => id).sort(),
        turn.tired.get(guest) ?? 0,
      ]),
    );
    // A character's know-how matters as what it can still teach, whoever taught it.
    const taught = (policy.game?.characters ?? []).map(({ id }) =>
      (turn.knows.get(holderOf({ characterId: id })) ?? []).map((known) => known.id).sort(),
    );
    return JSON.stringify([
      turn.state.entities.map(entityKey),
      loose.sort(),
      [...turn.senses.burning].sort(),
      turn.earned.map(({ id }) => id).sort(),
      turn.outcome,
      carried.flatMap(([objectId, by]) => (guests.includes(by) ? [] : [objectId])).sort(),
      visitors.sort(),
      taught,
      // Asks and help in force: who lifts with whom, holds or steadies for whom.
      helpKey(turn.helping),
      daysKey(policy, turn.day ?? 0),
      // A character whose help a departure ended stands where it helped until the next turn.
      [...(turn.stayed ?? [])].sort(),
    ]);
  };

  const seeds = new Map(
    play
      .initial(names[0]!)
      .turn.state.entities.map((entity) => [entity.objectId, entityKey(entity)]),
  );
  const nodes = new Map<string, Node>();
  // Positions by the fewest turns found to them: a join or a departure takes no turn.
  const buckets: Node[][] = [];
  function reach(position: Shared, turns: number, from?: Node["from"]) {
    const found = key(position);
    let node = nodes.get(found);
    if (node && node.turns <= turns) return node;
    if (node) Object.assign(node, { position, turns, from });
    else {
      if (nodes.size >= limit) return undefined;
      const won = position.turn.outcome === "won";
      node = {
        position,
        turns,
        order: nodes.size,
        ...(from && { from }),
        previous: [],
        next: [],
        remaining: won ? 0 : Infinity,
        expanded: false,
      };
      nodes.set(found, node);
    }
    (buckets[turns] ??= []).push(node);
    return node;
  }

  for (const starter of [names[0]!, ...named]) reach(play.initial(starter), 0);
  for (let turns = 0; turns < buckets.length; turns++) {
    const bucket = buckets[turns] ?? [];
    for (let index = 0; index < bucket.length; index++) {
      const node = bucket[index]!;
      if (node.expanded || node.turns !== turns) continue;
      node.expanded = true;
      if (!node.remaining || turns >= SCENARIO_LIMITS.steps) continue;
      const { position } = node;
      const { guests, turn } = position;
      const snapshots = play.snapshots(position);
      for (const [seat, visitor] of guests.entries()) {
        const snapshot = snapshots[seat]!;
        const candidates = [
          ...actions(policy, snapshot),
          ...play.rulings(position, visitor),
          ...play.gifts(position, visitor),
        ];
        if (snapshot.spaceId === play.entry) {
          for (const { objectId, holder } of turn.possessions)
            if (holder.kind === "persona" && holder.personaId !== visitor)
              candidates.push({ kind: "recall", objectId });
          // A thing whose last carrier has left, wherever it lies.
          for (const [objectId, by] of turn.carried ?? [])
            if (!guests.includes(by)) candidates.push({ kind: "recall", objectId });
        }
        for (const action of candidates) {
          const next = play.act(position, visitor, action);
          if (!next) continue;
          const target = reach(next, turns + 1, { node, step: { visitor, action } });
          if (!target) return undefined;
          target.previous.push(node);
          node.next.push(target);
        }
      }
      if (guests.length < maximum) {
        const joiners = [names.find((name) => !guests.includes(name))!, ...named];
        for (const joiner of joiners)
          if (
            !guests.includes(joiner) &&
            !reach(play.join(position, joiner), turns, {
              node,
              step: { visitor: joiner, join: true },
            })
          )
            return undefined;
      }
      if (guests.length > 1)
        for (const visitor of guests)
          if (
            !reach(play.leave(position, visitor), turns, { node, step: { visitor, leave: true } })
          )
            return undefined;
    }
  }

  // Multi-source reverse BFS over actions alone: the fewest turns the visitors present need to win.
  const winning = [...nodes.values()].filter((node) => !node.remaining);
  for (const node of winning)
    for (const previous of node.previous) {
      if (previous.remaining !== Infinity) continue;
      previous.remaining = node.remaining + 1;
      winning.push(previous);
    }
  const trapped = [...nodes.values()]
    .sort((a, b) => a.turns - b.turns || a.order - b.order)
    .find((node) => node.turns + node.remaining > SCENARIO_LIMITS.steps);
  if (!trapped) return succeed({ walkthrough, visitors: maximum, positions: nodes.size });

  const route: Step[] = [];
  let root = trapped;
  for (; root.from; root = root.from.node) route.push(root.from.step);
  // A persona a binding names may start the game; others start as the first visitor.
  const [starter] = root.position.guests;
  if (starter !== names[0]) route.push({ visitor: starter!, start: true });
  route.reverse();
  const { position, message } = describe(policy, trapped);
  return failed(
    {
      code: "TRAPPED",
      path: "game.visitors",
      message: `${message} Route: ${route.map((step) => told(policy, step)).join(", ") || "none"}.`,
    },
    {
      position,
      route,
      ...(trapped.from && { how: trapHow(policy, identity, trapped.from.node, trapped) }),
    },
  );
}

/**
 * Where each declared thing can be: the room it is in, held there or loose, lying loose in a place,
 * or held by a visitor; and the room each visitor is in, a visitor no binding names standing for
 * any such visitor, as they are interchangeable.
 */
function placeFacts(
  policy: PrivateGameDefinition["policy"],
  identity: (guest: string) => string | null,
  { position: { turn, guests } }: Node,
) {
  const holderOf = new Map(
    turn.possessions.flatMap(({ objectId, holder }) =>
      holder.kind === "persona" ? [[objectId as string, String(holder.personaId)] as const] : [],
    ),
  );
  const things = turn.state.entities.flatMap(({ objectId, spaceId, containment }) => {
    if (containment?.kind !== "object") return [];
    if (!policy.entities.some(({ id }) => id === objectId)) return [];
    const heldBy = holderOf.get(objectId);
    const room = heldBy ? turn.places.get(heldBy) : spaceId;
    return [
      JSON.stringify(["thing", objectId, "in", room]),
      JSON.stringify(
        heldBy ? ["thing", objectId, "held", heldBy] : ["thing", objectId, "at", room],
      ),
    ];
  });
  const visitors = guests.map((guest) =>
    JSON.stringify(["visitor", identity(guest) ?? "", turn.places.get(guest)]),
  );
  return [...things, ...visitors];
}

/**
 * Why the act from `before` to `after` loses the shared game: the rooms each thing could be in,
 * held or loose, and each remaining visitor could reach, by the actions of the visitors present
 * before it, and never by the actions of those who remain after.
 */
function trapHow(
  policy: PrivateGameDefinition["policy"],
  identity: (guest: string) => string | null,
  before: Node,
  after: Node,
) {
  const reach = (from: Node) => {
    const nodes = new Set([from]);
    for (const node of nodes) for (const next of node.next) nodes.add(next);
    return new Set([...nodes].flatMap((node) => placeFacts(policy, identity, node)));
  };
  const ahead = reach(after);
  const things = new Map<string, { rooms: string[]; places: string[]; holders: string[] }>();
  const visitors = new Map<string, string[]>();
  for (const fact of [...reach(before)].sort()) {
    if (ahead.has(fact)) continue;
    const parsed = JSON.parse(fact) as string[];
    if (parsed[0] === "visitor") {
      const [, kind, room] = parsed as [string, string, string];
      visitors.set(kind, [...(visitors.get(kind) ?? []), room]);
      continue;
    }
    const [, id, kind, at] = parsed as [string, string, string, string];
    const thing = things.get(id) ?? { rooms: [], places: [], holders: [] };
    things.set(id, thing);
    if (kind === "held") thing.holders.push(at);
    else if (kind === "in") thing.rooms.push(at);
    else thing.places.push(at);
  }
  // Rooms are compared by id and named only here, so two rooms sharing a name stay apart.
  const rooms = (ids: string[]) => or(ids.map((id) => roomName(policy, id)));
  const or = (names: string[]) =>
    names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0]!;
  const lasting = [...things].map(([id, { rooms: inRooms, places, holders }]) => {
    const loose = places.filter((place) => !inRooms.includes(place));
    const never = [
      ...(inRooms.length ? [`be in ${rooms(inRooms)}`] : []),
      // A room it can never be in is a room it can never lie in either.
      ...(loose.length ? [`lie in ${rooms(loose)}`] : []),
      ...(holders.length ? [`be held by ${or(holders)}`] : []),
    ];
    return `The ${thingName(policy, id)} can never again ${never.join(", nor ")}.`;
  });
  for (const guest of [...after.position.guests].sort()) {
    const unreached = visitors.get(identity(guest) ?? "");
    if (unreached) lasting.push(`${guest} can never reach ${rooms(unreached)}.`);
  }
  return {
    lost: [{ goal: "win", kind: "win" }],
    lasting,
    words: `After it, the win can no longer be reached. ${lasting.join(" ")}`.trim(),
  };
}

function thingName(policy: PrivateGameDefinition["policy"], id: string) {
  const item = policy.entities.find(
    (entity) => id === entity.id || id === visitorHandle(policy, entity),
  );
  return item?.name ?? id;
}

function placeName(policy: PrivateGameDefinition["policy"], id: string | undefined) {
  return policy.spaces.find((space) => space.id === id)?.name ?? String(id);
}

/** A room's name, with its id beside it when another room shares that name. */
function roomName(policy: PrivateGameDefinition["policy"], id: string) {
  const name = placeName(policy, id);
  const shared = policy.spaces.filter((space) => space.name === name).length > 1;
  return shared ? `${name} (${id})` : name;
}

function describe(policy: PrivateGameDefinition["policy"], { position, turns }: Node) {
  const { turn, guests } = position;
  const holderOf = new Map(
    turn.possessions.flatMap(({ objectId, holder }) =>
      holder.kind === "persona" ? [[objectId as string, String(holder.personaId)] as const] : [],
    ),
  );
  const visitors = [...guests].sort().map((visitor) => ({
    visitor,
    spaceId: turn.places.get(visitor)!,
    holding: [...holderOf].flatMap(([id, by]) => (by === visitor ? [id] : [])).sort(),
  }));
  const things = turn.state.entities.flatMap((entity) => {
    if (entity.containment?.kind !== "object") return [];
    if (!policy.entities.some(({ id }) => id === entity.objectId)) return [];
    const heldBy = holderOf.get(entity.objectId);
    return [{ id: entity.objectId, spaceId: entity.spaceId, ...(heldBy && { heldBy }) }];
  });
  const parts = [
    ...visitors.map(
      ({ visitor, spaceId, holding }) =>
        `${visitor} in ${placeName(policy, spaceId)} holding ${holding.map((id) => thingName(policy, id)).join(" and ") || "nothing"}`,
    ),
    ...things.map(({ id, spaceId, heldBy }) =>
      heldBy
        ? `${thingName(policy, id)} held by ${heldBy}`
        : `${thingName(policy, id)} in ${placeName(policy, spaceId)}`,
    ),
  ];
  return {
    position: { visitors, things, turns },
    message: `The visitors who remain cannot win: ${parts.join("; ")}.`,
  };
}

function told(policy: PrivateGameDefinition["policy"], step: Step) {
  if ("join" in step) return `${step.visitor} joins`;
  if ("leave" in step) return `${step.visitor} leaves`;
  if ("start" in step) return `${step.visitor} starts`;
  const { action } = step;
  const name = (id: string) => thingName(policy, id);
  const deed = (() => {
    switch (action.kind) {
      case "move":
        return `moves ${action.exit}`;
      case "pickup":
        return `takes ${name(action.objectId)}`;
      case "drop":
        return `drops ${name(action.objectId)}`;
      case "touch":
        return "touches";
      case "listen":
        return "listens";
      case "light":
        return `lights ${name(action.target)}`;
      case "extinguish":
        return `puts out ${name(action.target)}`;
      case "referee":
        return action.ruling && "kind" in action.ruling && action.ruling.kind === "found"
          ? "asks the referee and finds"
          : `asks the referee to ${action.action}`;
      case "recall":
        return `recalls ${name(action.objectId)}`;
      case "give":
        return `gives ${name(action.objectId)} to ${action.characterId}`;
      case "accept":
        return `says yes to ${action.personId}`;
      case "put":
        return `puts ${name(action.objectId)} in ${name(action.containerId)}`;
      case "use":
        return `uses ${name(action.toolId)} on ${name(action.targetId)}`;
      default:
        return action.kind;
    }
  })();
  return `${step.visitor} ${deed}`;
}
