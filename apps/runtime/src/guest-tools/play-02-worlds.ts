import { type Entering, programProperties, refuse, tokenOf } from "./play.js";
import { playerWorlds, visibleCompany } from "./private-world.js";
import { text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool<Entering>({
  name: "play_worlds",
  description:
    "List this player’s joined town and private worlds, most recent first. Show only this player the names, lastVisit and the players and residents they can see (null if unavailable). Pass their choice as worldName to play_join, or use the matching worldId for duplicate names.",
  properties: { token: text },
  optional: ["token"],
  programProperties,
  readOnly: true,
  run: async (_shared, args, context) => {
    const token = await tokenOf(args.token, args.guest, context);
    if (!token) throw refuse("Use the player's token or program guest name.");
    const worlds = [];
    for (const world of await playerWorlds(context, token)) {
      const { name, worldId, keeper, lastVisit } = world;
      const people = await visibleCompany(context, token, world);
      worlds.push({ name, worldId, keeper, lastVisit, people });
    }
    return { private: true, worlds };
  },
});
