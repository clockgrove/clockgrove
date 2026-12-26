import { forgottenTables, gamesView, lookAsVisitor } from "@clockgrove/kernel";
import { readGameTable, withClientTransaction } from "@clockgrove/persistence";
import { withGameWritings } from "../../game-carryover.js";
import { withGameKnowledge } from "../../game-knowledge.js";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    games: true;
  }
  interface LookFields {
    /** The visible room description including any writing received at birth. */
    readonly description: string;
  }
  interface LookReads {
    /** The world's games as this visitor may read them (`shared_games`). */
    visitorGames(): Promise<ReturnType<typeof gamesView>>;
  }
}

export const gamesLookFamily: LookFamily<"games"> = {
  id: "games",
  looks: [
    {
      order: 90,
      async show({ client, authorization, visitor, sight, state }) {
        const map = await withGameWritings(
          client,
          authorization,
          visitor,
          sight.policy,
          sight.anchor,
        );
        if (map === sight.policy) return {};
        // Let the same sight rules hide the inscriptions with the rest of the room.
        const room = lookAsVisitor(map, sight.anchor, state, sight.possessions, sight.observer);
        return room.ok ? { description: room.description } : {};
      },
    },
  ],
  reads: {
    async visitorGames(read) {
      const { client, authorization, installed, state, visitor, person } = read;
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
      const view = gamesView(
        games,
        state.games,
        player,
        (id) => person(id).name,
        (key) => tables.get(key),
      );
      return withGameKnowledge(read, view);
    },
  },
};
