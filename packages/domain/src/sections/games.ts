import { type GamesState, validateGamesState } from "../games.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    games: {
      state: "games";
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    /** The games visitors play here ([games](../../docs/games.md)); absent until the first starts. */
    readonly games?: GamesState;
  }
}

const validateStateGames: (value: unknown) => void = validateGamesState;

export const gamesSection: WorldSection<"games"> = {
  id: "games",
  state: {
    games: { order: 110, check: (state) => validateOwnedPart(state.games, validateStateGames) },
  },
};
