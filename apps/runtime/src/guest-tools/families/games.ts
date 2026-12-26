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
      "game-start": { fields: ["game"] },
      "game-invite": { fields: ["gameId", "personaId"] },
      "game-join": { fields: ["gameId"] },
      "game-give-up": { fields: ["gameId"] },
      "game-agree": { fields: ["gameId"] },
    },
    description:
      "; or play a game (`shared_games` lists them): start one (`game`), invite someone here to it (`gameId`, `personaId`), join one you were invited to, give it up, or agree to stop, which ends it once everyone playing has agreed",
  },
};
