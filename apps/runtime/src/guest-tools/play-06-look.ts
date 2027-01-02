import type { JsonSchemaType } from "@modelcontextprotocol/server";
import { definePlayTool, lookForPlay } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { FILE_WORDS, object, text } from "./schema.js";

definePlayTool({
  name: "play_look",
  description:
    "Look around, which takes no time. Pass roster true to privately list current players in join order with id, name and leader, including those away. A private world's leader also gets whoever only watches, marked `watching`. In a private world, look.leader names who can invite and remove players. `look` has the place, its exits, the things and people here (id, name), what the player carries (`inventory`) and their `claims` that lapse when left untended, and their `acts` that wait for an earlier one, or how those that waited turned out. `perceived`, quoted `speech` and ordered `items` are what they perceived since your last call. Pass plot to read their plot of land too." +
    FILE_WORDS,
  turns: true,
  properties: {
    token: text,
    roster: { type: "boolean" },
    clip: {
      ...text,
      description:
        "Collect a pending picture, sound clip or radio play by its clip id with the same player's token. No new look or perceptions. Pass presents for images or audio.",
    },
    placeId: text,
    plot: {
      ...(object({ plotId: text, since: text }, ["plotId", "since"]) as object),
      description:
        "`{}` for the plot the player holds, or, holding none, the open plots here to claim; plotId for one they hold, help on or stand by. Answers its crop, what its can, basket and store hold, the wells it can be filled from, its trade offers, and `report.lines`: what happened to it after `since` (simulation milliseconds).",
    } as JsonSchemaType,
  },
  optional: ["roster", "clip", "placeId", "plot"],
  readOnly: true,
  async run(shared, { token, clip, placeId, plot, roster }, context) {
    const scope = await shared.scopeOf(token);
    if (clip) return {};
    const members =
      roster &&
      (await shared.required("runtime", "/v1/runtime/private-worlds/roster", token, {
        version: 1,
        ...scope,
      }));
    const look = await lookForPlay(shared, token, scope, placeId, plot ? undefined : true);
    const land = plot && (await sharedRun("plot")(shared, { ...plot, token }, context));
    // A plot can still refuse, so only consume its news here, after the plot succeeds.
    const { opening, ...unread } = await shared.perceptions(token, scope, look, { entering: true });
    return {
      ...(members && { roster: members.roster }),
      ...(opening && { opening }),
      look,
      ...unread,
      ...(land && { plot: land }),
    };
  },
});
