import type { GuestFamily } from "../family.js";

declare module "../family.js" {
  interface GuestFamilies {
    games: true;
  }
}

export const gamesGuestFamily: GuestFamily<"games"> = {
  id: "games",
  commons: {
    actions: {
      "game-start": { order: 210, fields: ["game"] },
      "game-invite": { order: 220, fields: ["gameId", "personaId"] },
      "game-join": { order: 230, fields: ["gameId"] },
      "game-give-up": { order: 240, fields: ["gameId"] },
      "game-agree": { order: 250, fields: ["gameId"] },
    },
    schemas: {},
    description: {
      order: 40,
      text: "; or play a game (`shared_games` lists them): start one (`game`), invite someone here to it (`gameId`, `personaId`), join one you were invited to, give it up, or agree to stop, which ends it once everyone playing has agreed",
    },
  },
};
