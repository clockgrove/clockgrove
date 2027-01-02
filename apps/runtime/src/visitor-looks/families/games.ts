import { NO_SCENE_INTEREST } from "@clockgrove/contracts";
import {
  type EndedGame,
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
  visitorItemById,
  visitorRoute,
  visitorsOf,
} from "@clockgrove/kernel";
import {
  type HintProgress,
  nextHintLevel,
  PostgreSqlWorldOwnerReader,
  readGameTable,
  recordHint,
  withClientTransaction,
} from "@clockgrove/persistence";
import { withGameWritings, writingOffers } from "../../game-carryover.js";
import { withGameKnowledge } from "../../game-knowledge.js";
import { hintKnowledge } from "../../hint-knowledge.js";
import { recordedHint } from "../../living-hints.js";
import { playChecks } from "../../play-caller.js";
import { assistsOff, playerAssists } from "../../player-assists.js";
import { readScenePerceptions } from "../../scene-perceptions.js";
import type { WordsModel } from "../../visitor-referee.js";
import { walkthroughHint } from "../../walkthrough-hints.js";
import { worldIntroduction } from "../../world-introduction.js";
import type { LookFamily, SightedRead } from "../family.js";
import { wayBack } from "../way-back.js";

/** Match only events whose scene actually identified the performer to this player. */
async function scoreWitnesses(read: SightedRead) {
  const { client, context, scope, stored, head, installed, state, visitor, authorization } = read;
  const player = { ...visitor, principalId: authorization.principalId };
  const wanted = new Set<string>();
  let after = head;
  let through = 0n;
  const seen = new Map<string, { id: string; name: string; text: string }>();
  if (!state.games) return seen;
  const request = (source: EndedGame["source"]) => {
    if (!source || samePerson(source, player)) return;
    if (source.departure) {
      wanted.add(source.departure.eventId);
      const left = BigInt(source.departure.sequence);
      if (left <= after) after = left - 1n;
    }
    wanted.add(source.eventId);
    const sequence = BigInt(source.sequence);
    if (sequence <= after) after = sequence - 1n;
    if (sequence > through) through = sequence;
  };
  for (const game of [...state.games.open, ...state.games.ended]) {
    if (!game.players.some((p) => samePerson(player, p))) continue;
    if ("source" in game) request(game.source);
    const shared = installed.policy.games?.find((g) => g.id === game.game)?.score?.shared;
    for (const p of game.players) {
      const mine = samePerson(player, p);
      if (!mine && !shared) continue;
      for (const change of p.changes ?? []) request(change.source);
    }
  }
  if (!wanted.size) return seen;
  await readScenePerceptions(
    client,
    new PostgreSqlWorldOwnerReader(client),
    context,
    {
      principalId: context.principalId,
      acknowledgedRevision: null,
      connectionVersion: 1,
      audience: { ...scope, privacyClass: "public_scene", interest: NO_SCENE_INTEREST },
    },
    {
      stored,
      after,
      describe: false,
      cues: [],
      guestEvidence: {
        page: { through, complete: () => !wanted.size },
        joined() {},
        perceived(frame, _sequence, source, _category, subject, said, people) {
          if (!wanted.has(source.eventId) || frame.detailLevel !== "full") return;
          const actor = source.attribution?.personaId;
          const id =
            subject?.personId ??
            ("actorId" in frame ? frame.actorId : undefined) ??
            said?.id ??
            ("speech" in frame ? frame.speech.speakerPersonaId : undefined) ??
            (people?.some((p) => p.kind === "persona" && p.personaId === actor)
              ? actor
              : undefined);
          if (!id) return;
          const name =
            source.attribution?.principalId === "game-character" ||
            ("actorId" in frame && frame.actorId === id)
              ? (installed.policy.entities.find((e) => e.id === id)?.name ?? id)
              : read.person(id).name;
          seen.set(source.eventId, { id, name, text: frame.description });
          wanted.delete(source.eventId);
        },
      },
    },
  );
  return seen;
}

declare module "../family.js" {
  interface LookFamilies {
    games: true;
  }
  interface LookFields {
    /** The visible room description including any writing received at birth. */
    readonly description: string;
    /** Only an ending player may still write for later worlds. */
    readonly writingActs: Awaited<ReturnType<typeof writingOffers>>;
    readonly introduction: ReturnType<typeof worldIntroduction>;
    readonly over: string;
  }
  interface LookReads {
    /** The world's games as this visitor may read them (`play_games`). */
    visitorGames(): ReturnType<typeof withGameKnowledge>;
    /** Help with a game this visitor plays: the one named, else the first that has any to give. */
    visitorHint(
      level: GameHintLevel | undefined,
      gameId?: string,
      backTo?: string,
      model?: () => WordsModel | undefined,
      preview?: boolean,
    ): Promise<Awaited<ReturnType<typeof recordedHint>> | Awaited<ReturnType<typeof wayBack>>>;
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
      playerOnly: true,
      async show({ state, client, authorization, visitor, sight, requests }) {
        if (
          !state.games?.ended.length ||
          !sight.policy.games?.some((game) => game.endings.some((e) => e.carryover))
        )
          return {};
        const writingActs = await writingOffers(
          client,
          authorization,
          visitor,
          requests?.writingOffers,
        );
        return writingActs.length ? { writingActs } : {};
      },
    },
    {
      order: 90,
      async show({ client, authorization, visitor, sight, state, requests }) {
        const map = await withGameWritings(
          client,
          authorization,
          visitor,
          sight.policy,
          sight.anchor,
          requests?.writings,
        );
        if (map === sight.policy) return {};
        // Let the same sight rules hide the inscriptions with the rest of the room.
        const room = lookAsVisitor(map, sight.anchor, state, sight.possessions, sight.observer);
        return room.ok ? { description: room.description } : {};
      },
    },
    {
      order: 90,
      show({ state, visitor, authorization, sight, person }) {
        const checks = playChecks();
        if (checks?.joined)
          checks.joinGames = gamesView(
            sight.policy.games,
            state.games,
            { ...visitor, principalId: authorization.principalId },
            (id) => person(id).name,
          );
        return {
          introduction: worldIntroduction(sight.policy),
          ...(state.games?.over !== undefined && { over: state.games.over }),
        };
      },
    },
  ],
  reads: {
    async visitorHint(read, requested, gameId, backTo, model, preview) {
      const enabled =
        read.hint?.assists ??
        (await withClientTransaction(
          read.client,
          { authorization: read.authorization, begin: "BEGIN READ ONLY" },
          () => playerAssists(read.client, read.scope),
        ));
      if (!enabled) return { ok: false as const, ...assistsOff };
      if (backTo !== undefined) {
        const reply = await wayBack(read, backTo);
        await recordHint(read, {
          text: reply.ok ? reply.hint.text : reply.reason,
          cost: 0,
          outcome: reply.ok ? "given" : "refused",
          ruling: reply.ok ? "visited" : reply.code,
        });
        return reply;
      }
      const { authorization, installed, state, visitor } = read;
      const player = { ...visitor, principalId: authorization.principalId };
      const sight = { ...read.sight, current: { state, possessions: read.sight.possessions } };
      // Select the same first eligible game without running a walkthrough or screen twice.
      const select = (level: GameHintLevel, text?: string) =>
        gameHint(installed.policy.games, state.games, player, level, gameId, () => text, sight);
      const first = select(requested ?? "nudge");
      if (!first.ok) return recordedHint(read, first, requested ?? "nudge", gameId, model);
      const id = first.hint.gameId;
      const open = state.games?.open.find((g) => g.gameId === id);
      const member = open?.players.find((one) => samePerson(one, player));
      const { discoveries } = sight.observer.senses;
      const knowledge = hintKnowledge(read);
      const route = visitorRoute(visitorsOf(state).body(player));
      const progress: HintProgress = {
        head: read.head.toString(),
        partition: visitor.partitionId,
        observations: {
          awarded: member?.awarded ?? [],
          visible: [...(knowledge?.handles ?? [])],
          found: discoveries
            .filter((d) => d.personaId === visitor.personaId)
            .map((d) => d.objectId),
          places: [...route.keys()],
          visibleWays: knowledge?.visibleWays ?? [],
          ways: [...route].flatMap(([from, exits]) => [...exits].map((exit) => ({ from, exit }))),
        },
      };
      const next = await nextHintLevel(read, id, progress, state.simulationTime);
      const level = requested ?? next;
      const declaration = installed.policy.games?.find((g) => g.id === open?.game);
      const text =
        open && declaration?.walkthroughHints
          ? await walkthroughHint(read, declaration, open, level, progress)
          : undefined;
      return recordedHint(
        read,
        select(level, text),
        level,
        id,
        model,
        { progress, knowledge },
        preview,
      );
    },
    async visitorGames(read) {
      const { client, authorization, installed, state, visitor, person } = read;
      const { games } = installed.policy;
      const player = { ...visitor, principalId: authorization.principalId };
      const tables = new Map<string, NonNullable<Awaited<ReturnType<typeof readGameTable>>>>();
      const forgotten = forgottenTables(games, state.games, player);
      if (forgotten.length)
        await withClientTransaction(
          client,
          { authorization, begin: "BEGIN READ ONLY" },
          async () => {
            for (const key of forgotten) {
              const table = await readGameTable(client, visitor, key);
              if (table) tables.set(key, table);
            }
          },
        );
      const view = gamesView(
        games,
        state.games,
        player,
        (id) => person(id).name,
        (key) => tables.get(key),
        await scoreWitnesses(read),
        (id) => visitorItemById(installed.policy, id)?.name,
      );
      return withGameKnowledge(read, view);
    },
  },
};
