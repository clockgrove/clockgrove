import { gamesView } from "@clockgrove/kernel";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    games: true;
  }
  interface LookReads {
    /** The world's games as this visitor may read them (`shared_games`). */
    visitorGames(): Promise<ReturnType<typeof gamesView>>;
  }
}

export const gamesLookFamily: LookFamily<"games"> = {
  id: "games",
  reads: {
    visitorGames: async ({ installed, state, visitor, person }) =>
      gamesView(installed.policy.games, state.games, visitor.personaId, (id) => person(id).name),
  },
};
