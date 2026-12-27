import {
  type GameDeclaration,
  type GameHintLevel,
  gamePhase,
  type OpenGame,
  samePerson,
} from "@clockgrove/domain";
import {
  decideGame,
  forgottenTables,
  type GameAction,
  gameChoices,
  gameHint,
  gamesView,
  lookAsVisitor,
} from "@clockgrove/kernel";
import { readGameTable, withClientTransaction } from "@clockgrove/persistence";
import { withGameWritings, writingOffers } from "../../game-carryover.js";
import { withGameKnowledge } from "../../game-knowledge.js";
import { screenedHint } from "../../living-hints.js";
import type { WordsModel } from "../../visitor-referee.js";
import { walkthroughHint } from "../../walkthrough-hints.js";
import type { LookFamily } from "../family.js";
import { wayBack } from "../way-back.js";

declare module "../family.js" {
  interface LookFamilies {
    games: true;
  }
  interface LookFields {
    /** The visible room description including any writing received at birth. */
    readonly description: string;
    /** Only an ending player may still write for later worlds. */
    readonly writingActs: Awaited<ReturnType<typeof writingOffers>>;
    readonly over: string;
  }
  interface LookReads {
    /** The world's games as this visitor may read them (`shared_games`). */
    visitorGames(): Promise<ReturnType<typeof gamesView>>;
    /** Help with a game this visitor plays: the one named, else the first that has any to give. */
    visitorHint(
      level: GameHintLevel,
      gameId?: string,
      backTo?: string,
      model?: () => WordsModel | undefined,
    ): Promise<Awaited<ReturnType<typeof screenedHint>> | Awaited<ReturnType<typeof wayBack>>>;
  }
}

/** What a player may do about the sealed round that is open; what they give is theirs to choose. */
function roundActs(game: GameDeclaration | undefined, open: OpenGame) {
  const phase = game && gamePhase(game, open);
  const { round } = open.turn ?? {};
  if (phase?.rule !== "sealed" || !round) return [];
  const at = { gameId: open.gameId, round };
  const { choose } = phase;
  return [
    choose
      ? {
          ...at,
          kind: "game-choose" as const,
          option: choose.by === "bid" ? "0" : choose.options[0]!.id,
        }
      : { ...at, kind: "game-orders" as const, orders: [] },
    { ...at, kind: "game-withdraw" as const },
  ];
}

export const gamesLookFamily: LookFamily<"games"> = {
  id: "games",
  // Only what the rules of the games would let this player do now, in the world as it stands.
  async acts({ authorization, installed, state, visitor, roles, visitors }) {
    const { games: declared = [] } = installed.policy;
    if (declared.length === 0) return [];
    const { principalId } = authorization;
    const here = await visitors();
    const player = { ...visitor, principalId, roles, visitors: here };
    const may = (action: GameAction) => decideGame(declared, state.games, player, action).ok;
    // Where players choose their start, there is an act for each start still open.
    const enter = (
      action: Extract<GameAction, { kind: "game-start" | "game-join" }>,
      { startIds }: ReturnType<typeof gameChoices>,
    ) => (startIds?.map((startId) => ({ ...action, startId })) ?? [action]).filter(may);
    return [
      ...declared.flatMap((game) =>
        enter({ kind: "game-start", game: game.id }, gameChoices(game)),
      ),
      ...(state.games?.open ?? []).flatMap((open) => {
        const { gameId } = open;
        const game = declared.find(({ id }) => id === open.game);
        return [
          ...(game ? enter({ kind: "game-join", gameId }, gameChoices(game, open)) : []),
          ...(["game-pass", "game-give-up", "game-agree"] as const).flatMap((kind) =>
            may({ kind, gameId }) ? [{ kind, gameId }] : [],
          ),
          ...(game?.question &&
          open.since !== undefined &&
          !open.accountHeld &&
          open.players.some((one) => one.status === "playing" && samePerson(one, player))
            ? [{ kind: "game-account", gameId }]
            : []),
          ...roundActs(game, open)
            .filter(may)
            .map(({ kind, round }) => ({ kind, gameId, round })),
          // Whom to invite is the player's to choose, when there is anyone they could.
          ...(here.some(({ personaId }) => may({ kind: "game-invite", gameId, personaId }))
            ? [{ kind: "game-invite", gameId }]
            : []),
        ];
      }),
    ];
  },
  looks: [
    {
      order: 89,
      async show({ playingGuest, state, client, authorization, visitor, sight }) {
        if (
          !playingGuest ||
          !state.games?.ended.length ||
          !sight.policy.games?.some((game) => game.endings.some((e) => e.carryover))
        )
          return {};
        const writingActs = await writingOffers(client, authorization, visitor);
        return writingActs.length ? { writingActs } : {};
      },
    },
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
    {
      order: 90,
      show: ({ state }) => (state.games?.over === undefined ? {} : { over: state.games.over }),
    },
  ],
  reads: {
    async visitorHint(read, level, gameId, backTo, model) {
      if (backTo !== undefined) return wayBack(read, backTo);
      const { authorization, installed, state, visitor } = read;
      const player = { ...visitor, principalId: authorization.principalId };
      return screenedHint(
        read,
        gameHint(installed.policy.games, state.games, player, level, gameId, (game, open) =>
          walkthroughHint(read, game, open, level),
        ),
        model,
      );
    },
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
