import { gameActs, MAX_ROUND_ORDERS } from "@clockgrove/domain";
import type { GuestFamily } from "../family.js";
import { gameGoals, introductions } from "../game-goals.js";
import { message, text } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    games: true;
  }
  interface GuestLook {
    /** The game whose ending stopped this world. */
    readonly over?: string;
  }
}

export const gamesGuestFamily: GuestFamily<"games"> = {
  id: "games",
  commands: {
    "visitor.commons": {
      report(observe, token, scope, payload) {
        const kind = message(payload?.action)?.kind;
        if (kind === "game-start" || kind === "game-join") return gameGoals(observe, token, scope);
        return undefined;
      },
    },
  },
  look: {
    remember(look, seen) {
      const pack = message(seen.introduction);
      if (pack) introductions.set(look, pack);
    },
    fields: {
      over: { order: 80, value: ({ over }) => (typeof over === "string" ? over : undefined) },
    },
  },
  commons: {
    order: 50,
    actions: {
      "game-start": { fields: ["game"], optional: ["sideId", "startId"] },
      "game-invite": { fields: ["gameId", "personaId"], optional: ["sideId"] },
      "game-join": { fields: ["gameId"], optional: ["startId"] },
      "game-give-up": { fields: ["gameId"] },
      "game-agree": { fields: ["gameId"] },
      ...Object.fromEntries(
        // The tool's fields are texts: an act of another shape is sent by a client that knows it.
        gameActs.flatMap(({ kind, fields, schema }) => (schema ? [] : [[kind, { fields }]])),
      ),
      "game-orders": { fields: ["gameId", "round", "orders"] },
      "game-choose": { fields: ["gameId", "round", "option"] },
      "game-withdraw": { fields: ["gameId", "round"] },
    },
    schemas: {
      round: { type: "integer", minimum: 1 },
      orders: {
        type: "array",
        maxItems: MAX_ROUND_ORDERS,
        items: {
          type: "object",
          properties: { type: text, payload: { type: "object" } },
          required: ["type", "payload"],
          additionalProperties: false,
        },
      },
    },
    description:
      '; or play a game (`play_games` lists them): start one (`game`), invite someone here to it (`gameId`, `personaId`), choose a side for either with optional `sideId`, join one you were invited to, pass your turn, use a listed `startId` to choose a start when starting or joining, give it up, or agree to stop, which ends it once everyone playing has agreed. Where its `turn` is a sealed round, nobody else learns what you give until everyone\'s settles together: give or change your orders with `game-orders` (`round`, and `orders` in the order you want them done, each an act this round takes as `{type, payload}`, such as `{type: "visitor.move", payload: {exit}}`; an empty list says you are done), your vote, bid or pick with `game-choose` (`option`: its id, or your bid in digits), or take it back with `game-withdraw`',
  },
};
