// test-tier: 0
// test-seconds: 1
// test-claim: A game that starts with the world runs from the world's start, two people of one persona
//  are two players, someone who leaves before play makes room, a carried score outlives the tables a
//  state keeps, giving up and agreeing may stop the world, players read what would end a game,
//  and only those who gave up can play at another table of the same game.
import {
  applyGameFact,
  GAME_TABLES_KEPT,
  type GameDeclaration,
  type GamePerson,
  type GamesState,
  type GameTable,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  decideGame,
  forgottenTables,
  type GameAction,
  gamesView,
  settleGames,
} from "../src/index.js";

const person = (name: string, personaId = name): GamePerson => ({
  principalId: `${name}-principal`,
  worldMembershipId: `${name}-member`,
  personaId,
});
const [ada, bo, cy, di] = [person("ada"), person("bo"), person("cy"), person("di")];
const outcome = {
  name: "Over",
  says: "It is over.",
  result: "neither",
  others: "neither",
} as const;
const game = (more: Partial<GameDeclaration>): GameDeclaration => ({
  id: "g",
  name: "Game",
  about: "A game.",
  players: { min: 1, max: 4 },
  start: { on: "players" },
  atOnce: 8,
  endings: [],
  givingUp: outcome,
  agreeing: outcome,
  ...more,
});
const hour = 3_600_000;

/** One world with `declared`, everyone of `here` in one room. */
function table(declared: GameDeclaration, here: readonly GamePerson[], mayStop = false) {
  const visitors = here.map((one) => ({ ...one, spaceId: "room" }));
  let games: GamesState | undefined;
  const journal = new Map<string, GameTable>();
  const settle = (time: number, arrived?: GamePerson, startedBy?: GamePerson) => {
    const settled = settleGames(
      [declared],
      games,
      { time: BigInt(time), thing: () => undefined, visitors, holds: () => false },
      {
        from: 0n,
        ...(arrived && { arrived: { person: arrived, roles: [] } }),
        happened: () => startedBy,
        mayStop,
      },
      (key) => journal.get(key),
    );
    games = settled.games;
    for (const fact of settled.facts)
      if (fact.action === "game-ended" && fact.table) journal.set(fact.table.key, fact.table);
    return settled.facts;
  };
  const act = (who: GamePerson, action: GameAction) => {
    const decided = decideGame([declared], games, { ...who, roles: [], visitors }, action);
    if (!decided.ok) return decided.code;
    games = applyGameFact(games, decided.fact, 0n);
    return settle(0);
  };
  const view = (who: GamePerson) =>
    gamesView(
      [declared],
      games,
      who,
      (id) => id,
      (key) => journal.get(key),
    );
  return { act, settle, view, state: () => games! };
}

const late: GameDeclaration["endings"] = [
  { ...outcome, id: "late", how: "An hour.", when: { is: "elapsed", ms: hour }, who: "any" },
];

it("runs a game that starts with the world from the world's start, not from who comes", () => {
  const world = table(game({ start: { on: "world" }, atOnce: 1, endings: late }), [ada]);
  expect(world.settle(10)).toMatchObject([{ action: "game-start", players: [], from: "0" }]);
  expect(world.settle(hour / 2, ada)).toMatchObject([{ action: "game-join", begins: true }]);
  expect(world.settle(hour)).toMatchObject([{ action: "game-ended", ending: "late" }]);
});

it("tells two people who share a persona apart", () => {
  const twin = person("twin", "ada");
  const { act, view, state } = table(game({ players: { min: 2, max: 3 } }), [ada, twin, bo]);
  act(ada, { kind: "game-start", game: "g" });
  const gameId = "game-1";
  expect(act(twin, { kind: "game-give-up", gameId })).toBe("not-playing");
  expect(act(twin, { kind: "game-join", gameId })).toBe("not-invited");
  act(ada, { kind: "game-invite", gameId, personaId: "ada" });
  expect(state().open[0]!.invited).toEqual([twin]);
  act(twin, { kind: "game-join", gameId });
  act(ada, { kind: "game-agree", gameId });
  expect(view(twin).playing[0]!.players).toEqual([
    { id: "ada", name: "ada", you: false, status: "playing", agrees: true, score: 0 },
    { id: "ada", name: "ada", you: true, status: "playing", agrees: false, score: 0 },
  ]);
  expect(view(bo).playing).toEqual([]);
});

it("seats only the player who gave up at the next table by hand or by event", () => {
  for (const start of [{ on: "players" }, { on: "event", type: "VisitorSpeech" }] as const) {
    const { act, settle, state } = table(game({ start }), [ada, bo]);
    const begin = () =>
      start.on === "event"
        ? settle(0, undefined, ada)
        : act(ada, { kind: "game-start", game: "g" });
    const inviteBo = (gameId: string) => {
      act(ada, { kind: "game-invite", gameId, personaId: bo.personaId });
      return act(bo, { kind: "game-join", gameId });
    };
    begin();
    if (start.on === "players") inviteBo("game-1");
    act(ada, { kind: "game-give-up", gameId: "game-1" });
    begin();
    expect(state().open).toMatchObject([
      {
        gameId: "game-1",
        since: 0n,
        players: [
          { ...ada, status: "gave-up" },
          { ...bo, status: "playing" },
        ],
      },
      { gameId: "game-2", since: 0n, players: [{ ...ada, status: "playing" }] },
    ]);
    expect(inviteBo("game-2")).toBe("already-playing");
    if (start.on === "players") {
      expect(act(bo, { kind: "game-start", game: "g" })).toBe("already-playing");
    } else {
      begin();
      expect(state().open).toHaveLength(2);
    }
  }
});

it("gives the place of someone who leaves before play begins to another", () => {
  const world = table(game({ players: { min: 3, max: 3 } }), [ada, bo, cy, di]);
  const gameId = "game-1";
  const enter = (who: GamePerson) => {
    world.act(ada, { kind: "game-invite", gameId, personaId: who.personaId });
    world.act(who, { kind: "game-join", gameId });
  };
  world.act(ada, { kind: "game-start", game: "g" });
  enter(bo);
  world.act(bo, { kind: "game-give-up", gameId });
  enter(cy);
  expect(world.view(ada).playing[0]!.status).toBe("gathering");
  enter(di);
  expect(world.view(ada).playing[0]).toMatchObject({ status: "playing", players: { length: 3 } });
});

it("adds to a season's score however many others have played since", () => {
  const season = game({ score: { name: "Season", points: [], carry: { games: 2 } } });
  const others = Array.from({ length: GAME_TABLES_KEPT }, (_, at) => person(`p${at}`));
  const world = table(season, [ada, ...others]);
  const play = (who: GamePerson) => {
    world.act(who, { kind: "game-start", game: "g" });
    const gameId = world.state().open[0]!.gameId;
    const seen = world.view(who).playing[0]!.score;
    return [seen, world.act(who, { kind: "game-agree", gameId })] as const;
  };
  expect(play(ada)[1]).toMatchObject([{ table: { games: 1, complete: false } }]);
  for (const other of others) play(other);
  expect(world.state()).toMatchObject({ forgotten: true, tables: { length: GAME_TABLES_KEPT } });
  expect(forgottenTables([season], world.state(), ada)).toEqual([]);
  const [seen, ended] = play(ada);
  expect(seen).toMatchObject({ table: { games: 1 } });
  expect(ended).toMatchObject([{ table: { games: 2, complete: true } }]);
});

it("stops the world with giving up or agreeing where the pack says so, and tells what ends it", () => {
  const stops = { ...outcome, world: "stops" } as const;
  for (const [kind, more] of [
    ["game-give-up", { givingUp: stops }],
    ["game-agree", { agreeing: stops }],
  ] as const)
    for (const mayStop of [true, false]) {
      const { act, view, state } = table(game({ ...more, endings: late }), [ada], mayStop);
      act(ada, { kind: "game-start", game: "g" });
      expect(view(ada).playing[0]!.endsWhen).toMatchObject([
        { by: "goal", when: { is: "elapsed", ms: hour }, who: "any" },
        { by: "giving-up", fewerThan: 1 },
        { by: "agreeing", who: "all" },
      ]);
      act(ada, { kind, gameId: "game-1" });
      expect(state().over).toBe(mayStop ? "game-1" : undefined);
    }
});
