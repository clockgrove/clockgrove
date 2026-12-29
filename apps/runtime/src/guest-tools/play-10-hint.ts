import { GAME_HINT_LEVELS } from "@clockgrove/domain";
import { definePlayTool, refuse } from "./play.js";
import { kind, text } from "./schema.js";

const HINT_ROUTE = "/v1/runtime/visitors/hint";

definePlayTool({
  name: "play_hint",
  description:
    "Pass assists alone to switch hints, directions and suggested acts on or off for yourself in this world. Ask for help with a game the player is in, only when they want it. Omit level to start with a nudge and progress through pointer to answer. Pass preview to see the price without taking the hint. gameId, from play_games, says which game. For directions instead, pass only backTo with the id of a place you visited, to get the shortest known sequence of exits. If hint.cost is quoted, tell the player the cost. Only if they agree, submit hint.action with play_act and ask again for the same gameId and level. Returns hint, or a refused outcome when nobody here has one to give. Pass history alone to read past replies newest first, or include before with the earlier cursor. Owners see all players. It takes no time.",
  properties: {
    token: text,
    level: kind(...GAME_HINT_LEVELS),
    gameId: text,
    backTo: text,
    preview: { type: "boolean" },
    history: { type: "boolean" },
    before: text,
    assists: { type: "boolean" },
  },
  optional: ["level", "gameId", "backTo", "preview", "history", "before", "assists"],
  async run(shared, { token, level, gameId, backTo, preview, history, before, assists }) {
    const scope = await shared.scopeOf(token!);
    if (assists !== undefined) {
      if ([level, gameId, backTo, preview, history, before].some((field) => field !== undefined))
        throw refuse("Pass assists alone.");
      const saved = await shared.observe(
        "/v1/runtime/visitors/context",
        token!,
        scope,
        { revision: false },
        { assists },
      );
      return { assists: saved.assists };
    }
    if (history) {
      if ([level, gameId, backTo, preview].some((field) => field !== undefined))
        throw refuse("Pass history with only an optional before cursor.");
      const page = await shared.observe(
        "/v1/runtime/visitors/hint-history",
        token!,
        scope,
        before === undefined ? {} : { before },
      );
      return { ...page, private: true };
    }
    if (before !== undefined) throw refuse("Pass before only with history.");
    const asked = {
      ...(preview !== undefined && { preview }),
      ...(backTo !== undefined && { backTo }),
      ...(level !== undefined && { level }),
      ...(gameId !== undefined && { gameId }),
    };
    try {
      const { hint } = await shared.observe(HINT_ROUTE, token!, scope, asked);
      return { hint };
    } catch (error) {
      const refusal = shared.refusalOf(error);
      if (refusal?.status !== 409) throw error;
      const { error: code, reason } = refusal;
      return { outcome: { status: "refused", code, reason } };
    }
  },
});
