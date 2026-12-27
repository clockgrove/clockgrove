import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import {
  type GameCondition,
  type GameDeclaration,
  type GameHint,
  type GameHintLevel,
  type GamesState,
  type OpenGame,
  personaHolder,
  samePerson,
} from "@clockgrove/domain";
import {
  crossingHelpDenial,
  decideVisitorAction,
  decideVisitorMobility,
  lookAsVisitor,
  type MobilityAction,
  type MobilityState,
  meetsExitRequirement,
  settleGames,
  type VisitorSenses,
  visitorActLength,
  visitorInventory,
  visitorSpace,
} from "@clockgrove/kernel";
import { livingLook } from "./visitor-look.js";
import type { SightedRead } from "./visitor-looks/family.js";

interface Position extends MobilityState {
  here: SpaceId;
  senses: VisitorSenses;
  time: bigint;
  games: GamesState;
  first?: GameHint;
}

type Act =
  | { kind: "move"; exit: string }
  | Exclude<MobilityAction, { kind: "crossSpace" | "give" }>;
type Step = { act: Act; words: GameHint };

// Only the player's view supplies the words, even when searching toward a hidden goal.
function* steps(read: SightedRead, at: Position, things: Set<string>): Generator<Step> {
  const { policy, observer } = read.sight;
  const { state, here, senses, possessions } = at;
  const room = visitorSpace(policy, here);
  for (const { name } of room?.exits ?? []) {
    yield {
      act: { kind: "move", exit: name },
      words: {
        nudge: "Look for a way out.",
        pointer: `Consider the way marked “${name}”.`,
        answer: `Go through the “${name}” exit.`,
      },
    };
  }
  if (!things.size) return;
  const who = { ...observer, senses };
  const view = lookAsVisitor(policy, here, state, possessions, who);
  if (!view.ok) return;
  const scene = livingLook({
    state,
    view,
    sight: { ...read.sight, anchor: here, possessions, observer: who },
  });
  for (const [id, item] of scene.shown) {
    const seen = scene.inView.get(id)!;
    if (!things.has(id) && !seen.held) continue;
    const { objectId, containment } = seen.entity;
    const name = item.name;
    const nudge = seen.held ? "Think about what you carry." : "Look for something you can take.";
    const pointer = `Pay attention to ${name}.`;
    if (seen.held) {
      yield { act: { kind: "drop", objectId }, words: { nudge, pointer, answer: `Drop ${name}.` } };
      for (const [key, container] of scene.shown) {
        if (!things.has(key) || key === id) continue;
        const containerId = scene.inView.get(key)!.entity.objectId;
        yield {
          act: { kind: "placeInContainer", objectId, containerId },
          words: { nudge, pointer, answer: `Put ${name} in ${container.name}.` },
        };
      }
    } else if (containment?.containerId) {
      const containerId = containment.containerId;
      const parent = scene.shown.get(containerId);
      if (parent)
        yield {
          act: { kind: "removeFromContainer", objectId, containerId },
          words: { nudge, pointer, answer: `Take ${name} from ${parent.name}.` },
        };
    } else {
      yield {
        act: { kind: "pickup", objectId },
        words: { nudge, pointer, answer: `Pick up ${name}.` },
      };
    }
  }
}

function advance(read: SightedRead, at: Position, act: Act) {
  const {
    policy,
    observer: { personaId },
    facts,
  } = read.sight;
  const { spaceDefinitions = [] } = read.installed;
  const { state, possessions } = at;
  let { here, senses } = at;
  const visitor = { personaId, senses, spaceId: here, roles: read.roles, presentPersonas: [] };
  let action: MobilityAction;
  if (act.kind === "move") {
    const move = decideVisitorAction(policy, here, act, { ...visitor, state, possessions });
    if (!move.ok || move.transition?.kind !== "moved") return;
    const exit = visitorSpace(policy, here)!.exits.find((e) => e.name === act.exit)!;
    const inventory = visitorInventory(possessions, personaId);
    if (
      crossingHelpDenial(state, here, exit, personaHolder(personaId)) ||
      (exit.requires && !meetsExitRequirement(state, inventory, senses.burning, exit.requires))
    )
      return;
    here = move.spaceId;
    senses = { ...senses, crossings: [...senses.crossings, { ...move.transition, personaId }] };
    if (!inventory.length) return { here, senses, state, possessions };
    const frame = spaceDefinitions.find((s) => s.id === here)?.frame;
    if (!frame) return;
    action = {
      kind: "crossSpace",
      spaceId: here,
      exit: act.exit,
      frameId: decodeOpaqueId(frame.frameId, "SpatialFrameId"),
    };
  } else action = act;
  const moved = decideVisitorMobility(
    { ...policy, ...(facts && { facts }), spaceDefinitions },
    at,
    visitor,
    action,
  );
  if (moved.ok) return { here, senses, state: moved.state, possessions: moved.possessions };
}

function scopeOf(game: GameDeclaration) {
  const things = new Set<string>();
  let elapsed = 0;
  let complete = true;
  function visit(c: GameCondition): void {
    switch (c.is) {
      case "all":
      case "any":
        return c.of.forEach(visit);
      case "not":
        return visit(c.of);
      case "player-in":
      case "score":
        return;
      case "elapsed":
        elapsed = Math.max(elapsed, c.ms);
        return;
      case "thing-inside":
        things.add(c.container);
        things.add(c.thing);
        return;
      case "thing-in":
      case "player-holds":
        things.add(c.thing);
        return;
      default:
        complete = false;
    }
  }
  for (const { when } of [...game.endings, ...(game.score?.points ?? [])]) visit(when);
  return { things, elapsed, complete };
}

/** A breadth-first search of this player's acts. Undefined means no reliable answer. */
export function walkthroughHint(
  read: SightedRead,
  game: GameDeclaration,
  open: OpenGame,
  level: GameHintLevel,
) {
  const config = game.walkthroughHints;
  const {
    state,
    sight: {
      anchor,
      observer: { personaId, senses },
      possessions,
      policy,
    },
  } = read;
  if (!config || !anchor || !state.games || game.turns || open.since === undefined) return;
  const actor = { ...read.visitor, principalId: read.authorization.principalId };
  const { things, elapsed, complete } = scopeOf(game);
  if (!complete) return;
  let uncertain = open.players.length > 1;
  for (const room of policy.spaces)
    for (const { requires } of room.exits) {
      if (requires?.state === "held") things.add(requires.entityId);
      else if (requires) uncertain = true;
    }
  const queue: Position[] = [
    { here: anchor, state, possessions, senses, time: state.simulationTime, games: state.games },
  ];
  const visited = new Set<string>();
  let remaining = config.maxAttempts;
  for (const at of queue) {
    const playing = at.games.open.find((g) => g.gameId === open.gameId);
    if (!playing) return;
    const key = JSON.stringify([
      at.here,
      playing.players.map((p) => [p.awarded, p.score]),
      Math.min(elapsed, Number(at.time - (open.from ?? open.since))),
      visitorInventory(at.possessions, personaId),
      things.size &&
        at.state.entities
          .filter((e) => things.has(e.objectId))
          .map((e) => [e.objectId, e.spaceId, e.containment?.containerId]),
    ]);
    if (visited.has(key)) continue;
    visited.add(key);
    for (const { act, words } of steps(read, at, things)) {
      if (remaining-- <= 0) return;
      const next = advance(read, at, act);
      if (!next) continue;
      const time = at.time + BigInt(visitorActLength(policy, act.kind));
      const first = at.first ?? words;
      const { games } = settleGames(
        [game],
        at.games,
        {
          time,
          visitors: [{ ...actor, spaceId: next.here }],
          thing: (id) => next.state.entities.find((e) => e.objectId === id),
          holds: (who, id) =>
            next.possessions.some(
              (p) => p.objectId === id && p.holder.kind === "persona" && p.holder.personaId === who,
            ),
        },
        { from: at.time, actor, happened: () => undefined, mayStop: false },
        (key) => at.games.tables.find((t) => t.key === key),
      );
      if (!games) return;
      const ended = games.ended.find((e) => e.gameId === open.gameId);
      if (ended) {
        if (ended.players.some((p) => samePerson(p, actor) && p.result === "win"))
          return first[level];
      } else queue.push({ ...next, time, games, first });
    }
  }
  if (!uncertain) return config.unwinnable ?? "You can no longer win from here.";
}
