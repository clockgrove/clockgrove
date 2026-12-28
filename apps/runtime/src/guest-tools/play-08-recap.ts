import { GUEST_PERCEPTIONS_ROUTE } from "../guest-shared.js";
import { definePlayTool, refuse } from "./play.js";
import { type Fields, list, message, text } from "./schema.js";

// Describe the rule, never its private operands or the author's label for them.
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
      return "a player senses " + ("sound" in when ? "a sound" : "an object");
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
    case "chosen":
      return "a round produces a particular choice";
    case "account-held":
      return "the players give a correct account";
    default:
      return "the goal is met";
  }
}

function ending({ by, who, fewerThan, when, how, result, others }: Fields) {
  const outcome = { by, result, others };
  if (by === "giving-up") return { ...outcome, fewerThan, how };
  if (by === "agreeing") return { ...outcome, who, how };
  return { ...outcome, who, how: `The game ends when ${goal(when)}.` };
}

/** How much of the past a recap tells: enough to pick up a scene, in one short answer. */
const RECAP_ITEMS = 20;

definePlayTool({
  name: "play_recap",
  description: `Where the player is and what they were doing, to pick up after a break: \`look\`, the \`games\` they play with their score and what would end each, and \`latest\`, the last ${RECAP_ITEMS} things they perceived, oldest first, with eventIds for play_why. It takes no time, and what is new since your last call still comes with the next look. With a notebook, pass \`earlier\` as \`before\` to read the preceding page. Pass \`at\` with an eventId from your recap or "last" for the scene before leaving or stepping out. These looks are read-only.`,
  properties: { token: text, before: text, at: text },
  optional: ["before", "at"],
  readOnly: true,
  async run(shared, { token, before, at }) {
    const scope = await shared.scopeOf(token!);
    if (at !== undefined) {
      if (before !== undefined) throw refuse("Choose either at or before.");
      const { past } = await shared.observe(GUEST_PERCEPTIONS_ROUTE, token!, scope, {
        latest: RECAP_ITEMS,
        at,
      });
      if (!message(past)) throw refuse("No such look in your recap.");
      return { historical: true, look: past, games: [], latest: [] };
    }
    const look = await shared.lookAt(token!, scope);
    const {
      opening,
      items: latest,
      earlier,
    } = await shared.observe(GUEST_PERCEPTIONS_ROUTE, token!, scope, {
      latest: RECAP_ITEMS,
      ...(before !== undefined && { before }),
    });
    // Someone invited only to watch plays no game.
    const { playing } = look.watching
      ? { playing: [] }
      : await shared.observe("/v1/runtime/visitors/games", token!, scope);
    return {
      ...(typeof opening === "string" && { opening }),
      look,
      games: list(playing).map(({ endsWhen, ...game }) => ({
        ...game,
        endsWhen: list(endsWhen).map(ending),
      })),
      latest,
      ...(typeof earlier === "string" && { earlier }),
    };
  },
});
