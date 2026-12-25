import type { GameHintLevel } from "@clockgrove/domain";
import { forgottenTables, gameHint, gamesView } from "@clockgrove/kernel";
import { readGameTable, withClientTransaction } from "@clockgrove/persistence";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    games: true;
  }
  interface LookReads {
    /** The world's games as this visitor may read them (`shared_games`). */
    visitorGames(): Promise<ReturnType<typeof gamesView>>;
    /** Help with a game this visitor plays: the one named, else the first that has any to give. */
    visitorHint(level: GameHintLevel, gameId?: string): Promise<ReturnType<typeof gameHint>>;
  }
  interface LookFields {
    /** The game whose ending stopped this world: no act is open here any more. */
    readonly over: string;
  }
}

export const gamesLookFamily: LookFamily<"games"> = {
  id: "games",
  acts({ authorization, installed, state, visitor }) {
    const player = { ...visitor, principalId: authorization.principalId };
    const named = () => "";
    const view = gamesView(installed.policy.games, state.games, player, named);
    return [
      ...view.mayStart.map(({ id }) => ({ kind: "game-start", game: id })),
      ...view.invitations.map(({ id }) => ({ kind: "game-join", gameId: id })),
      ...view.playing.flatMap(({ id }) =>
        ["game-invite", "game-give-up", "game-agree"].map((kind) => ({ kind, gameId: id })),
      ),
    ];
  },
  looks: [
    {
      order: 90,
      show: ({ state }) => (state.games?.over === undefined ? {} : { over: state.games.over }),
    },
  ],
  reads: {
    async visitorHint({ authorization, installed, state, visitor }, level, gameId) {
      const player = { ...visitor, principalId: authorization.principalId };
      return gameHint(installed.policy.games, state.games, player, level, gameId);
    },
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
