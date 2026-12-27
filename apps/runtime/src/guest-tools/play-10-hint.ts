import { GAME_HINT_LEVELS } from "@clockgrove/domain";
import { definePlayTool } from "./play.js";
import { kind, text } from "./schema.js";

const HINT_ROUTE = "/v1/runtime/visitors/hint";

definePlayTool({
  name: "play_hint",
  description:
    "Ask for help with a game the player is in, only when they want it. Start with level nudge (the default), then pointer, and answer only if they ask for more. gameId, from play_games, says which game. For directions instead, pass only backTo with the id of a place you visited, to get the shortest known sequence of exits. If hint.cost is quoted, tell the player the cost. Only if they agree, submit hint.action with play_act and ask again for the same gameId and level. Returns hint, or a refused outcome when nobody here has one to give. It takes no time.",
  properties: { token: text, level: kind(...GAME_HINT_LEVELS), gameId: text, backTo: text },
  optional: ["level", "gameId", "backTo"],
  readOnly: true,
  async run(shared, { token, level, gameId, backTo }) {
    const scope = await shared.scopeOf(token!);
    const asked = {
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
