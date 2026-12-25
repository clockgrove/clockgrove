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
      "game-start": { order: 260, fields: ["game"] },
      "game-invite": { order: 270, fields: ["gameId", "personaId"] },
      "game-join": { order: 280, fields: ["gameId"] },
      "game-give-up": { order: 290, fields: ["gameId"] },
      "game-agree": { order: 300, fields: ["gameId"] },
    },
    schemas: {},
    description: {
      order: 50,
      text: "; or play a game (`shared_games` lists them): start one (`game`), invite someone here to it (`gameId`, `personaId`), join one you were invited to, give it up, or agree to stop, which ends it once everyone playing has agreed",
    },
  },
};
