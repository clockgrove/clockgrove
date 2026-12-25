import { forgottenTables, gamesView } from "@clockgrove/kernel";
import { readGameTable, withClientTransaction } from "@clockgrove/persistence";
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
    async visitorGames({ client, authorization, installed, state, visitor, person }) {
      const { games } = installed.policy;
      const player = { ...visitor, principalId: authorization.principalId };
      const tables = new Map<string, NonNullable<Awaited<ReturnType<typeof readGameTable>>>>();
      const forgotten = forgottenTables(games, state.games, player);
      if (forgotten.length)
        await withClientTransaction(client, { authorization }, async () => {
          for (const key of forgotten) {
            const table = await readGameTable(client, visitor, key);
            if (table) tables.set(key, table);
          }
        });
      return gamesView(
        games,
        state.games,
        player,
        (id) => person(id).name,
        (key) => tables.get(key),
      );
    },
  },
};
