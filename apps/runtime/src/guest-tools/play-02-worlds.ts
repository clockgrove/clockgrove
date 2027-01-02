import { type Entering, programProperties, refuse, tokenOf } from "./play.js";
import { playerWorlds } from "./player-worlds.js";
import { text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool<Entering>({
  name: "play_worlds",
  description:
    "List this player’s joined shared and private worlds, most recent first. Show only this player the names, lastVisit and the players and residents they can see (null if unavailable). `watching` marks a world they only watch. Pass their choice as worldName to play_join, or use the matching worldId for duplicate names.",
  properties: { token: text },
  optional: ["token"],
  programProperties,
  readOnly: true,
  run: async (_shared, args, context) => {
    const token = await tokenOf(args.token, args.guest, context);
    if (!token) throw refuse("Use the player's token or program guest name.");
    await context.reportFor?.(token);
    const worlds = [];
    for (const world of await playerWorlds(context, token, undefined, false, "company")) {
      const { name, worldId, keeper, lastVisit, watching } = world;
      const people = world.people ?? null;
      worlds.push({
        name,
        worldId,
        keeper,
        lastVisit,
        ...(watching === true && { watching }),
        people,
      });
    }
    return { private: true, worlds };
  },
});
