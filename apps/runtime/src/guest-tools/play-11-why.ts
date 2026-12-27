import { GUEST_PERCEPTIONS_ROUTE } from "../guest-shared.js";
import { citations, paperDay } from "./paper.js";
import { definePlayTool, refuse } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { list, text } from "./schema.js";

definePlayTool<{
  token: string;
  eventIds?: string[];
  day?: number;
  gameId?: string;
  thing?: string;
  before?: string;
}>({
  name: "play_why",
  description:
    "Why something happened. Pass an item's eventIds for those events and their recorded causes; with a gazette item's day, the ids the player did not perceive are read from that day's public feed. Pass gameId from play_games for your score changes, when and by which act. Pass thing for your perceived history of a thing by id or name. For a photo, recording or film in reach, see who left it there, when, and what was done to it since (before, its `earlier`, for what came before those). With none of these, the last thing the player perceived. It takes no time and uses up nothing new.",
  properties: {
    token: text,
    eventIds: citations,
    day: paperDay,
    gameId: text,
    thing: text,
    before: text,
  },
  optional: ["eventIds", "day", "gameId", "thing", "before"],
  readOnly: true,
  async run(shared, { token, eventIds, day, gameId, thing, before }, context) {
    if (gameId !== undefined) {
      if (
        eventIds !== undefined ||
        day !== undefined ||
        thing !== undefined ||
        before !== undefined
      )
        throw refuse("Pass gameId alone.");
      const games = await sharedRun("shared_games")(shared, { token }, context);
      const game = [...list(games.playing), ...list(games.ended)].find((one) => one.id === gameId);
      return { score: game?.score ?? null };
    }
    if (thing !== undefined) {
      if (eventIds !== undefined) throw refuse("Pass eventIds or thing, not both.");
      try {
        return await sharedRun("shared_who_left")(
          shared,
          { token, target: thing, before },
          context,
        );
      } catch (error) {
        const code = shared.refusalOf(error)?.error;
        if (code !== "not-media" && code !== "unknown-target") throw error;
        const { version: _version, ...history } = await shared.observe(
          "/v1/runtime/visitors/notebook",
          token,
          {},
          {
            scope: { version: 1, ...(await shared.scopeOf(token)) },
            thing,
            ...(before !== undefined && { before }),
          },
        );
        return history;
      }
    }
    let asked = eventIds;
    if (asked === undefined) {
      const scope = await shared.scopeOf(token);
      const { items: latest } = await shared.observe(GUEST_PERCEPTIONS_ROUTE, token, scope, {
        latest: 1,
      });
      asked = list(latest).flatMap((item) => item.eventIds as string[]);
      if (asked.length === 0) return { events: [] };
    }
    return sharedRun("shared_open")(shared, { token, eventIds: asked, day }, context);
  },
});
