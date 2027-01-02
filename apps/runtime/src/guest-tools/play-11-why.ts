import { MEDIA_REFUSAL_SENTENCES } from "@clockgrove/contracts";
import { PERCEPTIONS } from "../guest-shared.js";
import { MADE } from "./made.js";
import { citations, paperDay } from "./paper.js";
import { definePlayTool, refuse } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { FILE_WORDS, type Fields, list, text } from "./schema.js";

const comic =
  "For a comic of what happened to a thing, pass thing with strip true: `captions` tell it at once, with what the player missed left open, and `key` is there when it can be drawn. Then pass that key as strip, with `presents`, for the picture. ";

definePlayTool({
  discover(features, description, properties) {
    if (features.has("strip")) return { description, properties };
    const { strip: _strip, ...rest } = properties;
    return { description: description.replace(comic, ""), properties: rest };
  },
  name: "play_why",
  description:
    "Why something happened. Pass an item's eventIds for those events and their recorded causes; with a gazette item's day, the ids the player did not perceive are read from that day's public feed. Pass gameId from play_games for your score changes, when and by which act. Pass thing for your perceived history of a thing by id or name. Pass damage: true alone for all damage you may read. For a photo, recording or film in reach, see who left it there, when, and what was done to it since (before, its `earlier`, for what came before those). Pass refusalId from play_act or play_recap to revisit a refusal. " +
    comic +
    "With none of these, the last thing the player perceived or their refusal if more recent. It takes no time and uses up nothing new." +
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
    strip: { type: ["boolean", "string"] },
  },
  makes: true,
  optional: ["strip", "refusalId", "eventIds", "day", "gameId", "thing", "before", "damage"],
  readOnly: true,
  async run(
    shared,
    { token, refusalId, eventIds, day, gameId, thing, before, damage, strip },
    context,
  ) {
    if (refusalId !== undefined) {
      if ([eventIds, day, gameId, thing, before, damage].some((v) => v !== undefined))
        throw refuse("Pass refusalId alone.");
      const { refusal } = await shared.observe(
        "commandContext",
        token,
        await shared.scopeOf(token),
        { revision: false },
        { refusalId },
      );
      return refusal ? { refusal } : { refusal: null, unknown: true };
    }
    const history = async (query: object): Promise<Fields> => {
      const { version: _version, ...answer } = await shared.observe(
        "/v1/runtime/visitors/notebook",
        token,
        {},
        {
          scope: { version: 1, ...(await shared.scopeOf(token)) },
          ...query,
        },
      );
      const empty =
        !list(answer.entries).length &&
        !list(answer.changes).length &&
        !answer.shows &&
        !answer.earlier;
      const unknown =
        "why" in query ? Array.isArray(answer.captions) && !answer.captions.length : empty;
      return unknown ? { ...answer, unknown: true } : answer;
    };
    if (strip !== undefined && strip !== false) {
      const others = [eventIds, day, gameId, before, damage];
      if (thing === undefined || others.some((value) => value !== undefined))
        throw refuse("Pass strip with thing alone.");
      if (strip === true) {
        const { steps: _steps, ...told } = await history({ thing, why: true });
        return told;
      }
      if (context.presents !== "pictures" && context.presents !== "both")
        return { reason: MEDIA_REFUSAL_SENTENCES.client_cannot, reasonCode: "client_cannot" };
      const { image, ...told } = await history({ thing, why: strip });
      return { ...told, ...(image !== undefined && { [MADE]: list([image]) }) };
    }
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
      const games = await sharedRun("games")(shared, { token }, context);
      const game = [...list(games.playing), ...list(games.ended)].find((one) => one.id === gameId);
      return { score: game?.score ?? null, ...(!game && { unknown: true }) };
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
        return await sharedRun("who_left")(shared, { token, target: thing, before }, context);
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
        PERCEPTIONS,
        token,
        scope,
        {
          latest: 1,
        },
        { last: true },
      );
      if (refusal) return { refusal };
      asked = list(latest).flatMap((item) => item.eventIds as string[]);
      if (asked.length === 0) return { events: [], unknown: true };
    }
    return sharedRun("open")(shared, { token, eventIds: asked, day }, context);
  },
});
