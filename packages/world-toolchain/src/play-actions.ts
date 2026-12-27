import { sensesOf, visitorsOf } from "../../application/src/index.js";
import { type GameDeclaration, TRY_RESULTS, type TryResult } from "../../domain/src/index.js";
import { visitorDark, visitorHandle, visitorInView, visitorItem } from "../../kernel/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import { type Position, person } from "./play-world.js";

type Ordinary =
  | { kind: "move"; exit: string }
  | { kind: "pickup" | "drop"; objectId: string }
  | { kind: "put"; objectId: string; containerId: string }
  | { kind: "use"; toolId: string; targetId: string; use: string }
  | { kind: "listen" | "touch" }
  | { kind: "light" | "extinguish"; target: string };

export type Step = { player: number } & (
  | (Ordinary & { result?: TryResult })
  | { kind: "join" | "game-join" | "game-pass" }
  | { kind: "game-invite"; guest: number }
);

const fields = {
  move: ["exit"],
  pickup: ["objectId"],
  drop: ["objectId"],
  put: ["objectId", "containerId"],
  use: ["toolId", "targetId", "use"],
  listen: [],
  touch: [],
  light: ["target"],
  extinguish: ["target"],
  join: [],
  "game-join": [],
  "game-pass": [],
  "game-invite": ["guest"],
} satisfies Record<Step["kind"], string[]>;

export type ToolStep = { player: number; action: Record<string, unknown>; seated?: number };

export function steps(text: string): Step[] | { acts: ToolStep[] } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  if (!Array.isArray(value)) return;
  const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  const parsed: Step[] = [];
  const acts: ToolStep[] = [];
  for (const step of value) {
    if (!step || typeof step !== "object" || Array.isArray(step) || !positive(step.player)) return;
    const { player, ...action } = step;
    if (step.action) {
      if (
        typeof step.action.kind !== "string" ||
        (step.seated !== undefined && (!positive(step.seated) || step.seated < player))
      )
        return;
      acts.push(step);
      continue;
    }
    if (typeof step.kind !== "string" || !step.kind) return;
    acts.push({ player, action });
    if (!Object.hasOwn(fields, step.kind)) continue;
    const keys = fields[step.kind as Step["kind"]];
    if (
      "result" in step &&
      (!TRY_RESULTS.includes(step.result) || step.kind === "join" || step.kind.startsWith("game-"))
    )
      return;
    if (
      Object.keys(step).length !== 2 + keys.length + Number("result" in step) ||
      !keys.every((k) =>
        k === "guest" ? positive(step[k]) : typeof step[k] === "string" && step[k],
      )
    ) {
      // Guest commands can share a verb but use different operands, such as a game id.
      if (["move", "pickup", "drop"].includes(step.kind) || "result" in step) return;
      continue;
    }
    parsed.push(step);
  }
  return parsed.length === acts.length ? parsed : { acts };
}

function ordinary(action: Ordinary) {
  switch (action.kind) {
    case "move":
      return { type: "visitor.move", payload: { exit: action.exit } };
    case "use":
      return {
        type: "visitor.use",
        payload: { toolId: action.toolId, targetId: action.targetId, use: action.use },
      };
    case "pickup":
    case "drop":
    case "put":
      return {
        type: "visitor.mobility",
        payload: {
          action: action.kind === "put" ? { ...action, kind: "placeInContainer" } : action,
        },
      };
    default:
      return { type: "visitor.sense", payload: { action } };
  }
}

export function command(step: Step, gameId: string | undefined) {
  const { player: _, ...action } = step;
  switch (action.kind) {
    case "join":
      return { type: "visitor.join", payload: {} };
    case "game-invite":
      return {
        type: "visitor.commons",
        payload: {
          action: { kind: action.kind, gameId, personaId: person(action.guest).personaId },
        },
      };
    case "game-pass":
    case "game-join":
      return { type: "visitor.commons", payload: { action: { kind: action.kind, gameId } } };
    default: {
      const { result, ...plain } = action;
      const { type, payload } = ordinary(plain);
      return result
        ? { type: "visitor.try", payload: { gameId, result, type, action: payload } }
        : { type, payload };
    }
  }
}

// Only a name this player can distinguish may become an operand of a test.
function* handling(
  policy: VisitorPolicy,
  game: GameDeclaration,
  position: Position,
  player: number,
  space: string,
  objects: string[],
): Generator<Ordinary> {
  const { state } = position.document;
  const identity = person(player);
  const senses = sensesOf(visitorsOf(state), identity);
  const lit = !visitorDark(policy, space, state, senses);
  const current = {
    state,
    possessions: state.entities.flatMap(({ objectId, heldBy }) =>
      heldBy ? [{ objectId, holder: heldBy }] : [],
    ),
  };
  const view = visitorInView(policy, current, identity, space);
  const things = policy.entities.flatMap((item) => {
    const seen = view?.get(item.id);
    if (!seen || (!lit && !seen.held && !item.discoverBy)) return [];
    const name = visitorItem(policy, { ...identity, senses }, item, lit);
    return name?.id === visitorHandle(policy, item) ? [{ item, id: name.id }] : [];
  });
  for (const { item, id } of things) {
    if (objects.includes(item.id))
      yield { kind: view?.get(item.id)?.held ? "drop" : "pickup", objectId: id };
  }
  for (const { act } of game.tests ?? []) {
    switch (act.kind) {
      case "put": {
        const objectId = things.find((t) => t.item.id === act.objectId)?.id;
        const containerId = things.find((t) => t.item.id === act.containerId)?.id;
        if (objectId && containerId) yield { kind: "put", objectId, containerId };
        break;
      }
      case "use": {
        const targetId = things.find((t) => t.item.id === act.targetId)?.id;
        if (targetId)
          for (const { id: toolId, item } of things)
            if (item.toolUses?.some((use) => use === act.use))
              yield { kind: "use", toolId, targetId, use: act.use };
        break;
      }
      case "sensed": {
        const kind = act.sense;
        if (kind === "listen" || kind === "touch") yield { kind };
        if (kind === "light" || kind === "extinguish")
          for (const { item, id } of things) if (item.light) yield { kind, target: id };
        break;
      }
    }
  }
}

export function* choices(
  position: Position,
  policy: VisitorPolicy,
  game: GameDeclaration,
  players: number,
  objects: string[],
): Generator<Step[]> {
  const { state } = position.document;
  const open = state.games?.open.find((g) => g.game === game.id);
  for (let player = 1; player <= players; player++) {
    const { personaId } = person(player);
    const space = state.visitors?.find((v) => v.personaId === personaId)?.spaceId;
    if (!space) {
      yield [{ player, kind: "join" }];
      continue;
    }
    function* actions(): Generator<Ordinary> {
      for (const exit of policy.spaces.find((s) => s.id === space)?.exits ?? [])
        yield { kind: "move", exit: exit.name };
      if (objects.length || game.tests?.length)
        yield* handling(policy, game, position, player, space!, objects);
    }
    for (const action of actions()) {
      yield [{ player, ...action }];
      if (open && game.tests?.length)
        yield TRY_RESULTS.map((result) => ({ player, ...action, result }));
    }
    if (!open) continue;
    if (game.turns) yield [{ player, kind: "game-pass" }];
    if (game.start.on !== "players" || open.players.length >= players) continue;
    if (open.invited.some((p) => p.personaId === personaId)) yield [{ player, kind: "game-join" }];
    if (open.players.some((p) => p.personaId === personaId))
      for (let guest = 1; guest <= players; guest++) {
        const id = person(guest).personaId;
        if (
          state.visitors?.some((v) => v.personaId === id && v.spaceId === space) &&
          ![...open.players, ...open.invited].some((p) => p.personaId === id)
        )
          yield [{ player, kind: "game-invite", guest }];
      }
  }
}
