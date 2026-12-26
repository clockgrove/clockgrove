import { gameActs } from "@clockgrove/domain";
import type { GuestFamily } from "../family.js";

declare module "../family.js" {
  interface GuestFamilies {
    games: true;
  }
}

export const gamesGuestFamily: GuestFamily<"games"> = {
  id: "games",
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
    },
    description:
      "; or play a game (`shared_games` lists them): start one (`game`), invite someone here to it (`gameId`, `personaId`), choose a side for either with optional `sideId`, join one you were invited to, pass your turn, use a listed `startId` to choose a start when starting or joining, give it up, or agree to stop, which ends it once everyone playing has agreed",
  },
};
