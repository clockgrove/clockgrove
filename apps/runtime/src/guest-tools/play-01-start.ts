import { WORLD_ENTRIES, WORLD_TIMES } from "@clockgrove/application";
import { chosenName, definePlayTool, playerName, programProperties, tokenOf } from "./play.js";
import { startWorld } from "./private-world.js";
import { FILE_WORDS, key, kind, text, ticket } from "./schema.js";

definePlayTool({
  name: "play_start",
  discover(_features, description, properties, guestEntry) {
    const advice =
      guestEntry === "private"
        ? "Call this first for a new game. "
        : guestEntry === "shared"
          ? "Private starts are closed to guests here. Call play_join first. "
          : guestEntry === "both"
            ? "Call play_join first unless the player wants a private world. "
            : "";
    return { description: advice + description, properties };
  },
  destructive: true,
  commands: ["visitor.join"],
  description:
    "Start a world of the player's own from this world's pack and join it. Introduce the world by its title. Mention a private world's three-word worldName only when the player wants to save it or find it again. It is the same kind of place, with its own people and its story from the beginning. entry says who else may come: `invited` (the default), `anyone` who has its worldId, or `one`, the player alone. time, where the world leaves it to the player, says how its time runs: `own` (the default), by itself, or `play`, only as the player acts, waiting for them between. Returns world, the invitation to pass on (unless `one`), and what play_join returns. To be able to ask again safely, pass a new key of your choosing with the player's token: the same token and key answer with the same world and, while leading, a new invitation in place of the last. A key without a token starts nothing and is refused with a new token (`token-needed`): call again with that token and the same key. To restart or give up a world, send token, privateWorldId and operation (restart or give-up). Ask the player the returned question before repeating with their confirmation. Friends each do the same for restart, then the starter repeats their confirmation. When the name is refused once the world is made, the refusal still carries world, worldName, the invitation and a token in that world: go on with play_join, that token and a name, or the same name and its ticket." +
    FILE_WORDS,
  properties: {
    name: playerName,
    token: text,
    entry: kind(...WORLD_ENTRIES),
    time: kind(...WORLD_TIMES),
    key,
    operation: kind("restart", "give-up"),
    privateWorldId: text,
    confirmation: text,
    ticket,
  },
  optional: [
    "name",
    "token",
    "entry",
    "time",
    "key",
    "operation",
    "privateWorldId",
    "confirmation",
    "ticket",
  ],
  programProperties,
  run: async (shared, { guest, token, ...args }, context) => {
    const resume = await tokenOf(token, guest, context);
    const { name } = chosenName(args.name);
    return startWorld(shared, resume, name, args, context);
  },
});
