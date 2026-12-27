import { WORLD_ENTRIES, WORLD_TIMES } from "@clockgrove/application";
import { GUEST_PATH } from "../guest-shared.js";
import {
  chosenName,
  definePlayTool,
  type Entering,
  playerName,
  programProperties,
  tokenOf,
} from "./play.js";
import { sharedRun } from "./played-acts.js";
import { key, kind, text } from "./schema.js";
import { SharedRefusal } from "./shared-play.js";

definePlayTool<
  Entering & {
    entry?: string;
    time?: string;
    key?: string;
    operation?: string;
    privateWorldId?: string;
    confirmation?: string;
  }
>({
  name: "play_start",
  commands: ["visitor.join"],
  description:
    "Start a world of the player's own from this world's pack and join it. It is the same kind of place, with its own people and its story from the beginning. entry says who else may come: `invited` (the default), `anyone` who has its worldId, or `one`, the player alone. time, where the world leaves it to the player, says how its time runs: `own` (the default), by itself, or `play`, only as the player acts, waiting for them between. Returns world, the invitation to pass on (unless `one`), and what play_join returns. To be able to ask again safely, pass a new key of your choosing with the player's token: the same token and key answer with the same world and a new invitation in place of the last. A key without a token starts nothing and is refused with a new token (`token-needed`): call again with that token and the same key. To restart or give up a world, send token, privateWorldId and operation (restart or give-up). Ask the player the returned question before repeating with their confirmation. Friends each do the same for restart, then the starter repeats their confirmation.",
  properties: {
    name: playerName,
    token: text,
    entry: kind(...WORLD_ENTRIES),
    time: kind(...WORLD_TIMES),
    key,
    operation: kind("restart", "give-up"),
    privateWorldId: text,
    confirmation: text,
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
  ],
  programProperties,
  run: async (shared, { guest, token, ...args }, context) => {
    const player = await tokenOf({ guest, token } as Entering, context);
    // A key is its player's own. One who has no token yet would be someone new on every repeat, and
    // each would start another world: they get their token first, and nothing is started.
    if (args.key !== undefined && player === undefined)
      throw new SharedRefusal({
        ok: false,
        status: 409,
        error: "token-needed",
        reason: "Nothing was started. Call again with this token and the same key.",
        token: (await shared.required("games", GUEST_PATH, undefined, {})).token,
      });
    return sharedRun("start_world")(
      shared,
      { ...args, ...chosenName(args.name), token: player },
      context,
    );
  },
});
