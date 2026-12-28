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
  decideLivingSense,
  decideVisitorAction,
  decideVisitorMobility,
  decideVisitorUse,
  isPlaced,
  lookAsVisitor,
  MAXIMUM_WAIT_MS,
  type MobilityAction,
  type MobilityState,
  meetsExitRequirement,
  recordFlame,
  replayVisitorSense,
  settleGames,
  type VisitorSenses,
  visitorActLength,
  visitorInventory,
  visitorItemById,
  visitorSpace,
} from "@clockgrove/kernel";
import type { HintProgress } from "@clockgrove/persistence";
import { importedStep } from "./hint-route.js";
import { livingLook } from "./visitor-look.js";
import type { SightedRead } from "./visitor-looks/family.js";

interface Position extends MobilityState {
  here: SpaceId;
  senses: VisitorSenses;
  time: bigint;
  games: GamesState;
  first?: Step;
}

type Act =
  | { kind: "move"; exit: string }
  | { kind: "wait"; minutes: number }
  | { kind: "sense"; action: Parameters<typeof decideLivingSense>[3] }
  | { kind: "use"; action: Parameters<typeof decideVisitorUse>[3] }
  | Exclude<MobilityAction, { kind: "crossSpace" | "give" }>;
export type Step = { act: Act; words: GameHint };

// Only the player's view supplies the words, even when searching toward a hidden goal.
function* steps(
  read: SightedRead,
  at: Position,
  scope: ReturnType<typeof scopeOf>,
): Generator<Step> {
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
  const { things, thresholds, start, uses, discover } = scope;
  for (const ms of thresholds) {
    const remaining = start + BigInt(ms) - at.time;
    if (remaining <= 0n) continue;
    const minutes = Math.ceil(Math.min(Number(remaining), MAXIMUM_WAIT_MS) / 60_000);
    yield {
      act: { kind: "wait", minutes },
      words: {
        nudge: "There is no need to hurry.",
        pointer: "Give it some time.",
        answer: `Wait ${minutes} minute${minutes === 1 ? "" : "s"}.`,
      },
    };
  }
  // Even a race may require putting a heavy or room-bound possession down.
  if (!things.size && !visitorInventory(possessions, observer.personaId).length) return;
  if (discover)
    for (const kind of ["listen", "touch"] as const) {
      yield {
        act: { kind: "sense", action: { kind } },
        words: {
          nudge: "Something may escape your eye.",
          pointer: kind === "listen" ? "Trust your ears." : "Trust your hands.",
          answer: kind === "listen" ? "Listen here." : "Feel around here.",
        },
      };
    }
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
    const declaration = visitorItemById(policy, id);
    if (declaration?.light) {
      const lit = senses.burning.includes(objectId);
      yield {
        act: { kind: "sense", action: { kind: lit ? "extinguish" : "light", target: item.id } },
        words: {
          nudge: "Think about the light here.",
          pointer,
          answer: `${lit ? "Extinguish" : "Light"} ${name}.`,
        },
      };
    }
    if (uses.has(id))
      for (const use of declaration?.visitorUses ?? []) {
        for (const [key, tool] of scene.shown) {
          if (!visitorItemById(policy, key)?.toolUses?.includes(use)) continue;
          const toolId = scene.inView.get(key)!.entity.objectId;
          yield {
            act: { kind: "use", action: { use, toolId, targetId: objectId } },
            words: {
              nudge: "Consider what a tool could do.",
              pointer,
              answer: `Use ${tool.name} to ${use} ${name}.`,
            },
          };
        }
      }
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

// The solver uses identities. A winning step can still be impossible to name.
function describeStep(
  read: SightedRead,
  { act, words }: Step,
  level: GameHintLevel,
  progress: HintProgress,
) {
  const { state, sight } = read;
  const { policy, anchor, possessions, observer } = sight;
  const view = lookAsVisitor(policy, anchor, state, possessions, observer);
  if (!view.ok) return;
  const scene = livingLook({ state, sight, view });
  const unique = (id: string) => {
    const item = scene.shown.get(id);
    return (
      item &&
      [...scene.shown.values()].filter(
        (other) =>
          other.name.normalize("NFKC").toLowerCase() === item.name.normalize("NFKC").toLowerCase(),
      ).length === 1
    );
  };
  switch (act.kind) {
    case "move":
      if (!scene.ways.some((way) => way.name === act.exit)) return;
      progress.step = {
        event: "VisitorTransition",
        payload: { kind: "moved", fromSpaceId: anchor, exit: act.exit },
      };
      break;
    case "use":
      if (!unique(act.action.targetId) || !unique(act.action.toolId)) return;
      progress.step = { event: "visitor.use", payload: act.action };
      break;
    case "sense":
      if ("target" in act.action) {
        const handle = act.action.target;
        const target = [...scene.shown].find(([, item]) => item.id === handle);
        if (!target || !unique(target[0])) return;
        progress.step = {
          event: "visitor.sense",
          payload: {
            kind: "light-changed",
            objectId: target[0],
            burning: act.action.kind === "light",
          },
        };
      }
      break;
    case "wait":
      progress.step = {
        event: "ClockPolicyChanged",
        payload: { reason: "visitor.wait" },
        until: (state.simulationTime + BigInt(act.minutes * 60_000)).toString(),
      };
      break;
    default:
      if (!unique(act.objectId) || ("containerId" in act && !unique(act.containerId))) return;
      progress.step = { event: "visitor.mobility", payload: { action: act } };
  }
  return words[level];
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
  const visitor = {
    personaId,
    senses,
    spaceId: here,
    roles: read.roles,
    presentPersonas: (state.visitors ?? [])
      .filter((body) => body.spaceId === here && body.personaId !== personaId)
      .map((body) => body.personaId),
  };
  if (act.kind === "wait") return { here, senses, state, possessions };
  if (act.kind === "sense") {
    const result = decideLivingSense(policy, at, visitor, act.action);
    if (!result.ok || !result.facts.length) return;
    let after = state;
    for (const fact of result.facts) {
      senses = replayVisitorSense(senses, fact);
      if (fact.kind === "light-changed") after = recordFlame(after, fact.objectId, fact.burning);
    }
    return { here, senses, state: after, possessions };
  }
  if (act.kind === "use") {
    const result = decideVisitorUse(policy, at, visitor, act.action);
    return result.ok ? { here, senses, state: result.state, possessions } : undefined;
  }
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
    senses = replayVisitorSense(senses, { ...move.transition, personaId });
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
  return moved.ok
    ? { here, senses, state: moved.state, possessions: moved.possessions }
    : undefined;
}

function scopeOf(game: GameDeclaration, read: SightedRead, start: bigint) {
  const { policy } = read.sight;
  const uses = new Set<string>();
  const thresholds = new Set<number>();
  const things = new Set<string>();
  const destinations = new Set<string>();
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
        thresholds.add(c.ms);
        elapsed = Math.max(elapsed, c.ms);
        return;
      case "thing-state":
        if (c.state === "gone") complete = false;
        if (c.state !== "burning") uses.add(c.thing);
        things.add(c.thing);
        return;
      case "thing-inside":
        destinations.add(c.container);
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
  const dark = policy.spaces.some((room) => room.dark);
  const needsLight =
    dark ||
    policy.stateConditions?.some((rule) => rule.dark !== undefined && things.has(rule.entityId));
  for (const room of policy.spaces)
    for (const { requires } of room.exits) {
      if (!requires) continue;
      things.add(requires.entityId);
      if (requires.state === "opened") uses.add(requires.entityId);
    }
  for (const item of policy.entities) {
    if ((needsLight && item.light) || (uses.size && item.toolUses)) things.add(item.id);
  }
  // Freeing a slot can require removing an otherwise unrelated occupant.
  if (destinations.size)
    for (const { objectId, containment } of read.state.entities) {
      if (containment?.containerId && destinations.has(containment.containerId))
        things.add(objectId);
    }
  // Reaching an item in a container may first require discovering its parent.
  for (const id of things) {
    const parent = read.state.entities.find((e) => e.objectId === id)?.containment?.containerId;
    if (parent) things.add(parent);
  }
  const discover = policy.entities.some((item) => things.has(item.id) && item.discoverBy);
  return { things, elapsed, complete, uses, thresholds, start, dark, discover };
}

/** A breadth-first search of this player's acts. Undefined means no reliable answer. */
export function walkthroughHint(
  read: SightedRead,
  game: GameDeclaration,
  open: OpenGame,
  level: GameHintLevel,
  progress: HintProgress,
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
  if (!config || !anchor || !state.games || open.since === undefined) return;
  const actor = { ...read.visitor, principalId: read.authorization.principalId };
  const scope = scopeOf(game, read, open.from ?? open.since);
  const { things, elapsed, complete, dark } = scope;
  const initial = {
    here: anchor,
    state,
    possessions,
    senses,
    time: state.simulationTime,
    games: state.games,
  };
  if (config.route) {
    // A recorded route may involve acts outside the local solver's goal vocabulary.
    for (const item of policy.entities) {
      things.add(item.id);
      scope.uses.add(item.id);
    }
    scope.discover = true;
    const step = importedStep(read, open, config, steps(read, initial, scope));
    return step && describeStep(read, step, level, progress);
  }
  if (!complete || game.turns) return;
  const others = (state.visitors ?? []).filter(isPlaced).filter((v) => !samePerson(v, actor));
  const queue: Position[] = [initial];
  // Once the last elapsed condition holds, clock differences cannot change a result.
  // Crossings affect future moves only where darkness can hide a way.
  const visited = new Set<string>();
  let remaining = config.maxAttempts;
  for (const at of queue) {
    const playing = at.games.open.find((g) => g.gameId === open.gameId);
    if (!playing) return;
    const key = JSON.stringify([
      at.here,
      playing.players.map((p) => [p.awarded, p.score]),
      Math.min(elapsed, Number(at.time - scope.start)),
      at.senses.burning,
      at.senses.discoveries.map((d) => d.objectId),
      dark && at.senses.crossings.map((c) => [c.fromSpaceId, c.exit]).sort(),
      visitorInventory(at.possessions, personaId),
      things.size &&
        at.state.entities
          .filter((e) => things.has(e.objectId))
          .map((e) => [
            e.objectId,
            e.spaceId,
            e.containment?.containerId,
            e.useCondition,
            e.resource?.quantity,
          ]),
    ]);
    if (visited.has(key)) continue;
    visited.add(key);
    for (const step of steps(read, at, scope)) {
      const { act } = step;
      if (remaining-- <= 0) return;
      const next = advance(read, at, act);
      if (!next) continue;
      const duration =
        act.kind === "wait"
          ? act.minutes * 60_000
          : visitorActLength(policy, act.kind === "sense" ? act.action.kind : act.kind);
      const time = at.time + BigInt(duration);
      const first = at.first ?? step;
      const { games } = settleGames(
        [game],
        at.games,
        {
          time,
          visitors: [...others, { ...actor, spaceId: next.here }],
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
          return describeStep(read, first, level, progress);
      } else queue.push({ ...next, time, games, first });
    }
  }
  // A second player or a fastening can change reachability outside this search.
  if (open.players.length > 1 || policy.fastenings?.length) return;
  return config.unwinnable ?? "You can no longer win from here.";
}
