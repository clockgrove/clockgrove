import { GUEST_PERCEPTIONS_ROUTE } from "../guest-shared.js";
import { citations, paperDay } from "./paper.js";
import { definePlayTool, refuse } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { FILE_WORDS, list, text } from "./schema.js";

definePlayTool({
  name: "play_why",
  description:
    "Why something happened. Pass an item's eventIds for those events and their recorded causes; with a gazette item's day, the ids the player did not perceive are read from that day's public feed. Pass gameId from play_games for your score changes, when and by which act. Pass thing for your perceived history of a thing by id or name. Pass damage: true alone for all damage you may read. For a photo, recording or film in reach, see who left it there, when, and what was done to it since (before, its `earlier`, for what came before those). Pass refusalId from play_act or play_recap to revisit a refusal. With none of these, the last thing the player perceived or their refusal if more recent. It takes no time and uses up nothing new." +
    FILE_WORDS,
  properties: {
    token: text,
    refusalId: text,
    eventIds: citations,
    day: paperDay,
    gameId: text,
    thing: text,
    before: text,
    damage: { type: "boolean" },
  },
  optional: ["refusalId", "eventIds", "day", "gameId", "thing", "before", "damage"],
  readOnly: true,
  async run(shared, { token, refusalId, eventIds, day, gameId, thing, before, damage }, context) {
    if (refusalId !== undefined) {
      if ([eventIds, day, gameId, thing, before, damage].some((v) => v !== undefined))
        throw refuse("Pass refusalId alone.");
      const { refusal } = await shared.observe(
        "/v1/runtime/visitors/context",
        token,
        await shared.scopeOf(token),
        { revision: false },
        { refusalId },
      );
      return { refusal: refusal ?? null };
    }
    const history = async (query: object) => {
      const { version: _version, ...answer } = await shared.observe(
        "/v1/runtime/visitors/notebook",
        token,
        {},
        {
          scope: { version: 1, ...(await shared.scopeOf(token)) },
          ...query,
        },
      );
      return answer;
    };
    if (damage) {
      if ([eventIds, day, gameId, thing, before].some((value) => value !== undefined))
        throw refuse("Pass damage alone.");
      return history({ damage: true });
    }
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
    if (
      day !== undefined &&
      (eventIds === undefined || thing !== undefined || before !== undefined)
    )
      throw refuse("Pass day with eventIds alone.");
    if (before !== undefined && (thing === undefined || eventIds !== undefined))
      throw refuse("Pass before with thing alone.");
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
        return history({ thing, ...(before !== undefined && { before }) });
      }
    }
    let asked = eventIds;
    if (asked === undefined) {
      const scope = await shared.scopeOf(token);
      const { items: latest, refusal } = await shared.observe(
        GUEST_PERCEPTIONS_ROUTE,
        token,
        scope,
        {
          latest: 1,
        },
        { last: true },
      );
      if (refusal) return { refusal };
      asked = list(latest).flatMap((item) => item.eventIds as string[]);
      if (asked.length === 0) return { events: [] };
    }
    return sharedRun("shared_open")(shared, { token, eventIds: asked, day }, context);
  },
});
