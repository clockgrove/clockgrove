import type { GuestPlay } from "./family.js";
import { type Fields, list, message } from "./schema.js";

// Keep the pack's public introduction with the look that supplied it, outside the room description.
export const introductions = new WeakMap<object, Fields>();

export function introduction(look: object, goals: unknown) {
  const game = message(list(goals)[0]?.game);
  const pack = introductions.get(look);
  const title = game?.name ?? pack?.title;
  const about = game?.about ?? pack?.about;
  return {
    ...(typeof title === "string" && { title }),
    ...(typeof about === "string" && { about }),
  };
}

// The game read already leaves out a rule's private operands. Leave out the author's label too.
function goal(value: unknown): string {
  const when = message(value);
  switch (when?.is) {
    case "all":
    case "any":
      return `(${list(when.of)
        .map(goal)
        .join(when.is === "all" ? " and " : " or ")})`;
    case "not":
      return `it is false that (${goal(when.of)})`;
    case "thing-in":
      return "an object is in a particular place";
    case "thing-inside":
      return "an object is inside a container";
    case "thing-state":
      return `an object is ${when.state}`;
    case "amount":
      return "an amount reaches its target";
    case "player-in":
      return "a player reaches a place";
    case "player-holds":
      return "a player holds an object";
    case "player-holds-piece":
      return "a player holds a piece";
    case "player-laid":
      return "a player lays a piece";
    case "move-is":
      return "a player makes a particular move";
    case "sensed":
      return "a player senses " + (when.what === "sound" ? "a sound" : "an object");
    case "sound-stopped":
      return "a sound stops";
    case "sound-returned":
      return "a sound returns";
    case "dropped":
      return "a player drops an object";
    case "acted":
      return "a player performs an act";
    case "earned":
      return "a player earns a point";
    case "score":
      return `the score reaches ${when.atLeast}`;
    case "elapsed":
      return `the clock reaches ${Number(when.ms) / 1000} seconds of play`;
    case "tried":
      return `a test result is ${when.result}`;
    case "setting":
      return "a shared setting has a particular option";
    case "chosen":
      return "a round produces a particular choice";
    case "account-held":
      return "the players give a correct account";
    default:
      return "the goal is met";
  }
}

export function ending({ by, who, fewerThan, when, how, result, others }: Fields) {
  const outcome = { by, result, others };
  if (by === "giving-up") return { ...outcome, fewerThan, how };
  if (by === "agreeing") return { ...outcome, who, how };
  return { ...outcome, who, how: `The game ends when ${goal(when)}.` };
}

/** Only games this visitor plays, without seats, orders or private ending operands. */
export async function gameGoals(observe: GuestPlay["observe"], token: string, scope: Fields) {
  return goalsOf(await observe("/v1/runtime/visitors/games", token, scope));
}

export function goalsOf({ playing, over }: Fields) {
  const goals = list(playing).map(({ id, game, endsWhen }) => ({
    id,
    game,
    endsWhen: list(endsWhen)
      .filter(({ by }) => by === "goal")
      .map(ending),
  }));
  return {
    ...(goals.length && { goals }),
    ...(typeof over === "string" && { over, gameOver: "This world’s game has ended." }),
  };
}
