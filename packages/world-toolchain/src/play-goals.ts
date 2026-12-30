import { isDeepStrictEqual } from "node:util";
import type { GameDeclaration, WorldBehaviorPolicy } from "../../domain/src/index.js";
import { ceilingOf, visitorHandle } from "../../kernel/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import type { Step } from "./play-actions.js";
import type { Position } from "./play-world.js";

type Room = VisitorPolicy["spaces"][number];
type Crossing = { room: Room; out: Room["exits"][number]; back: string };

// In a reciprocal tree the first trip down each edge needs a player. Bringing
// a loose prize home needs a crossing back even if different players relay it.
function tree(policy: VisitorPolicy) {
  const rooms = new Map(policy.spaces.map((r) => [r.id, r]));
  const parents = new Map<string, Crossing>();
  const queue = new Set([policy.entrySpaceId]);
  for (const id of queue) {
    const room = rooms.get(id)!;
    for (const out of room.exits) {
      if (parents.get(id)?.room.id === out.to) continue;
      const reverse = rooms.get(out.to)?.exits.filter((e) => e.to === id);
      if (queue.has(out.to) || reverse?.length !== 1) return;
      parents.set(out.to, { room, out, back: reverse[0]!.name });
      queue.add(out.to);
    }
  }
  return { rooms, parents };
}

function only(value: object, fields: string[]) {
  return Object.keys(value).every((key) => fields.includes(key));
}

// The bound applies only to a restricted set of maps. Exclude alternate
// transport, mobile containers (recall carries contents), initial fire and
// mechanisms that could satisfy a dependency without a separate player act.
function ordinaryMap(policy: VisitorPolicy, behavior: WorldBehaviorPolicy, initial: Position) {
  const { state } = initial.document;
  return (
    only(policy, [
      "type",
      "schemaVersion",
      "entrySpaceId",
      "livingOnly",
      "sharedGuests",
      "spaces",
      "entities",
      "standingSounds",
      "maximumPlayers",
      "actLengths",
      "stateConditions",
      "fire",
      "harm",
      "mobility",
      "games",
      "playerNeeds",
      "carrying",
      "narrator",
      "residentRounds",
    ]) &&
    only(behavior, [
      "schemaVersion",
      "version",
      "decisionIntervalMs",
      "dryingPerInterval",
      "hungerPerInterval",
      "hungerWeight",
      "shelterWeight",
      "wetnessPerInterval",
      "amounts",
      "environment",
      "processes",
      "wellbeing",
    ]) &&
    !behavior.processes?.some((p) => p.command.type !== "amount.settle") &&
    !policy.playerNeeds?.setback &&
    !policy.mobility?.archetypes.some((a) => a.container && a.mobility !== "anchored") &&
    policy.entities.every(
      (e) =>
        (!e.manner || only(e.manner, ["knew"])) &&
        only(e, [
          "id",
          "article",
          "proper",
          "manner",
          "name",
          "description",
          "light",
          "protected",
          "discoverBy",
          "toolUses",
          "targetUses",
          "visitorUses",
          "unavailable",
        ]),
    ) &&
    policy.spaces.every((s) => !s.lights?.length) &&
    state.entities.every(
      (e) =>
        // Material flames can light a passage without a visitor carrying a lamp.
        state.elements?.things[e.objectId]?.heat !== "burning" &&
        only(e, [
          "objectId",
          "archetypeId",
          "spaceId",
          "pose",
          "containment",
          "resource",
          "conversationMode",
          "physics",
        ]) &&
        !e.containment?.containerId,
    )
  );
}

// A resident can relocate an intermediate prize, but must never carry the
// distant one, give things to players or deliver a prize straight to base.
function residentMoves(policy: VisitorPolicy, rooms: Map<string, Room>, prizes: Set<string>) {
  const moved = new Set<string>();
  for (const round of policy.residentRounds ?? []) {
    let space = round.startSpaceId;
    for (const step of round.steps) {
      if (step.kind === "go") {
        space = rooms.get(space)!.exits.find((e) => e.name === step.exit)!.to;
        continue;
      }
      if (step.kind === "inspect") continue;
      if (step.kind === "give") return;
      if (step.kind !== "drop") moved.add(step.objectId);
      const left =
        step.kind === "swap" ? step.leaveId : step.kind === "drop" ? step.objectId : undefined;
      if (left && space === policy.entrySpaceId && prizes.has(left)) return;
    }
  }
  return moved;
}

export function retrieval(
  policy: VisitorPolicy,
  game: GameDeclaration,
  behavior: WorldBehaviorPolicy,
  initial: Position,
) {
  if (
    policy.games?.length !== 1 ||
    game.start.on !== "world" ||
    game.players.min !== 1 ||
    game.tests ||
    game.turns ||
    game.starts ||
    game.endings.length !== 1 ||
    [game.givingUp, game.agreeing].some((o) => o.result === "win" || o.others === "win") ||
    !ordinaryMap(policy, behavior, initial)
  )
    return;
  const map = tree(policy);
  if (!map) return;
  const { rooms, parents } = map;
  const home = policy.entrySpaceId;
  const entity = (id: string) => initial.document.state.entities.find((e) => e.objectId === id);
  const item = (id: string) => policy.entities.find((i) => i.id === id);
  const when = game.endings[0]!.when;
  const conditions = when.is === "all" ? when.of : [when];
  const prizes = new Set<string>();
  const deposits = new Map<string, string>();
  for (const c of conditions) {
    if (c.is === "player-in" && c.space === home) continue;
    if (c.is === "thing-inside") {
      const box = entity(c.container);
      if (box?.spaceId !== home || ceilingOf(policy, box.archetypeId) !== "anchored") return;
      deposits.set(c.thing, c.container);
    } else if (
      c.is !== "player-holds" ||
      !conditions.some((x) => x.is === "player-in" && x.space === home)
    )
      return;
    if (!item(c.thing) || !entity(c.thing) || entity(c.thing)?.spaceId === home) return;
    prizes.add(c.thing);
  }
  const moved = residentMoves(policy, rooms, prizes);
  if (!moved) return;
  // Try the farthest fixed prize first. Other prizes cost no extra
  // crossings if they can be picked up on this same return path.
  let path: Crossing[] = [];
  for (const id of prizes) {
    if (moved.has(id)) continue;
    const chain: Crossing[] = [];
    let at: string = entity(id)!.spaceId;
    while (at !== home) {
      const link = parents.get(at);
      if (!link) return;
      chain.push(link);
      at = link.room.id;
    }
    if (chain.length > path.length) path = chain.reverse();
  }
  if (!path.length) return;
  const far = path.at(-1)!.out.to;
  const keys = new Set<string>();
  const doors = new Set<string>();
  const firstDarkExit = path.findIndex(
    ({ room, out }) => (room.dark && !out.lit) || out.requires?.state === "burning",
  );
  let ignite = firstDarkExit;
  for (const { out } of path) {
    const gate = out.requires;
    if (!gate) continue;
    if (gate.state === "opened") doors.add(gate.entityId);
    else keys.add(gate.entityId);
  }
  let discovery: VisitorPolicy["entities"][number]["discoverBy"];
  let darkFind = false;
  for (const id of prizes) {
    const thing = item(id)!;
    const space = entity(id)!.spaceId;
    if (space !== far && !path.some((c) => c.room.id === space)) return;
    if (thing.discoverBy) {
      if (space !== far || moved.has(id) || discovery) return;
      discovery = thing.discoverBy;
      darkFind = !!policy.stateConditions?.some(
        (c) => c.entityId === id && c.state === "found" && c.dark,
      );
    }
    if (
      ignite < 0 &&
      space === far &&
      rooms.get(far)?.dark &&
      !moved.has(id) &&
      policy.stateConditions?.some(
        (c) => c.entityId === id && c.state === "picked-up" && c.dark === false,
      )
    )
      ignite = path.length - 1;
  }
  // A lamp on the floor could illuminate the starting room for free.
  if (rooms.get(home)?.dark) return;
  const lights = policy.entities.filter((e) => e.light);
  const lamp = lights[0]?.id;
  if (ignite >= 0) {
    if (!lamp || lights.length !== 1 || moved.has(lamp)) return;
    keys.add(lamp);
  }
  if (doors.size && !lamp) return;
  if ([...keys].some((id) => entity(id)?.spaceId !== home)) return;
  // A dark discovery after a compulsory lit crossing costs one extra
  // act. Fuel exhaustion could do this for free, so exclude timed flames.
  const extinguish = darkFind && ignite >= 0;
  if (
    extinguish &&
    (behavior.processes?.length || firstDarkExit !== path.length - 1 || !rooms.get(far)?.dark)
  )
    return;
  const bound = {
    crossings: 2 * path.length,
    acquisitions: keys.size + prizes.size,
    placements: deposits.size,
    openings: doors.size,
    discoveries: Number(!!discovery),
    lighting: Number(ignite >= 0) + Number(extinguish),
  };
  const minimum = Object.values(bound).reduce((sum, n) => sum + n, 0);
  const steps: Step[] = [];
  const take = (objectId: string) => steps.push({ player: 1, kind: "pickup", objectId });
  for (const key of keys) take(key);
  for (const [i, { out }] of path.entries()) {
    if (lamp && i === ignite) steps.push({ player: 1, kind: "light", target: lamp });
    if (lamp && out.requires?.state === "opened")
      steps.push({
        player: 1,
        kind: "use",
        toolId: lamp,
        targetId: out.requires.entityId,
        use: "open",
      });
    steps.push({ player: 1, kind: "move", exit: out.name });
  }
  if (lamp && extinguish) steps.push({ player: 1, kind: "extinguish", target: lamp });
  if (discovery) steps.push({ player: 1, kind: discovery });
  const handle = (id: string) => visitorHandle(policy, item(id)!);
  for (const { out, back } of path.reverse()) {
    for (const id of prizes) if (entity(id)?.spaceId === out.to) take(handle(id));
    steps.push({ player: 1, kind: "move", exit: back });
  }
  for (const [id, containerId] of deposits)
    steps.push({ player: 1, kind: "put", objectId: handle(id), containerId });
  if (steps.length !== minimum) return;
  return {
    minimum,
    bound,
    matches(index: number, step: Step) {
      const proposed = steps[index];
      return step.kind === "offer"
        ? isDeepStrictEqual({ player: step.player, ...step.act }, proposed)
        : isDeepStrictEqual(step, proposed);
    },
  };
}
