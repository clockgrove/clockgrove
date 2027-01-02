// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 12
// test-claim: Orders given in secret stay secret, can be changed until their round closes, and settle together by declared rules whoever sent first; votes, bids and picks settle the same way.
import { withoutSealed } from "@clockgrove/domain";
import { gamesView } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { livingRefusalCodes } from "../../client/src/index.js";
import { swingTest } from "../../simulator/test/fixtures/skill-test.js";
import { buildVisitorWorldSource } from "../../simulator/test/fixtures/visitor-world.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { createTimelineClockPolicy } from "../src/index.js";
import { living, PLAYERS, type Player } from "./living-lighthouse.js";

const HAMMER = "beacon.hammer";
const AXE = "beacon.axe-01";
const DAY = 86_400_000;
const NOW = 1000n;
const CLOSES = NOW + BigInt(3 * DAY);
const night = {
  id: "night",
  rule: "sealed",
  from: "everyone",
  orders: { most: 2, kinds: ["drop", "take", "move"] },
  conflicts: "none",
  missing: "hold",
  lengthMs: 200_000,
  deadlineMs: 3 * DAY,
  remindMs: 2 * DAY,
  advance: false,
};
const { orders: _orders, ...choosing } = night;
const never = { is: "elapsed", ms: 1_000_000_000 };

async function table(
  phase: object | undefined,
  when: object = never,
  players = ["ada", "bo", "cal"],
  { game = {}, turns = {}, others = [], policy: more = {}, source } = {} as {
    game?: object;
    turns?: object;
    others?: object[];
    policy?: object;
    source?: Awaited<ReturnType<typeof buildVisitorWorldSource>>;
  },
) {
  const world = await living(
    await editVisitorPolicy(source ?? (await buildVisitorWorldSource()), (policy) => ({
      ...policy,
      ...more,
      games: [
        {
          id: "valleys",
          name: "Valleys",
          about: "One set of orders a day.",
          start: { on: "world" },
          players: { min: players.length, max: 3 },
          ...(phase && {
            turns: {
              acts: ["drop", "take", "move"],
              pieces: [HAMMER, AXE],
              leaveOnExit: false,
              phases: [phase].flat(),
              ...turns,
            },
          }),
          endings: [
            { id: "end", name: "End", how: "Choose.", says: "It is settled.", when, result: "win" },
          ],
          ...game,
        },
        ...others,
      ],
    })),
  );
  for (const name of players as Player[]) expect((await world.join(name)).refusal).toBeUndefined();
  const paused = createTimelineClockPolicy(
    {
      epoch: world.now(),
      wallEpoch: "1970-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 1,
      decisionIntervalMs: 100n,
    },
    world.now(),
    0n,
  );
  const clock = { ...paused, running: true };
  const act = (who: Player, action: object, at = NOW) =>
    world.act(who, "visitor.commons", { action: { gameId: "game-1", ...action } }, clock, at);
  const give = (who: Player, orders: object[], round = 1, at = NOW) =>
    act(who, { kind: "game-orders", round, orders }, at);
  const choose = (who: Player, option: string, round = 1) =>
    act(who, { kind: "game-choose", round, option });
  const games = (who: Player) =>
    gamesView(world.policy.games, world.state().games, world.body(who)!, (id) => id);
  const view = (who: Player) => games(who).playing[0]!;
  const holder = (thing: string) => {
    const by = world.thing(thing)?.heldBy;
    return by?.kind === "persona" ? by.personaId : undefined;
  };
  return { world, clock, act, give, choose, games, view, holder };
}
const take = (objectId: string) => ({
  type: "visitor.mobility",
  payload: { action: { kind: "pickup", objectId } },
});
const drop = (objectId: string) => ({
  type: "visitor.mobility",
  payload: { action: { kind: "drop", objectId } },
});
const news = ({ events }: { events: readonly { payload?: unknown }[] }) =>
  events.flatMap(({ payload }) => {
    const { fact } = (payload ?? {}) as { fact?: { action: string; news?: string } };
    return fact?.news ? [fact.news] : [];
  });
const north = { type: "visitor.move", payload: { exit: "north" } };
const south = { type: "visitor.move", payload: { exit: "south" } };

it("tells nobody a planted order until its round settles, and then its player alone", async () => {
  const planted = "beacon.planted-secret";
  const { world, clock, act, give, view } = await table(night);
  const before = view("cal");
  const given = await give("ada", [take(planted)]);
  expect(given.refusal).toBeUndefined();
  const refused = await act("bo", { kind: "game-withdraw", round: 1 });
  const direct = await world.act("bo", "visitor.mobility", take(HAMMER).payload, clock);
  expect(refused.code).toBe("nothing-given");
  expect(livingRefusalCodes).toContain(refused.code);
  expect(refused.append.projectionDelta).toMatchObject({
    refusal: { code: "nothing-given", rule: "Submission for this round" },
  });
  expect(direct.code).toBe("sealed-round");
  const bos = await give("bo", []);
  const seen = (value: unknown) =>
    JSON.stringify(value, (_key, held) => (typeof held === "bigint" ? `${held}` : held));
  const answers = [refused, direct, bos].map(({ append }) => [append.stableResult, append.events]);
  for (const told of [answers, view("bo"), view("cal")]) expect(seen(told)).not.toContain(planted);
  // The journal keeps the order apart, as evidence only the world's operator may read.
  expect(
    given.events
      .filter((event) => seen(event).includes(planted))
      .map(({ type, privacyClass }) => [type, privacyClass]),
  ).toEqual([["visitor.holding", "operator_evidence"]]);
  expect(view("ada").turn).toMatchObject({
    round: 1,
    deadline: String(CLOSES),
    done: true,
    of: 3,
    yours: { private: true, orders: [{ type: "visitor.mobility" }] },
  });
  expect(view("cal").turn).toMatchObject({ done: false, of: 3 });
  expect(view("cal")).toEqual(before);
  expect(view("cal").turn).not.toHaveProperty("yours");

  const waiting = view("bo");
  await give("cal", []);
  expect(view("bo")).toEqual(waiting);
  await world.alarm(clock, NOW);
  expect(view("ada")).toMatchObject({
    turn: { round: 2, done: false },
    lastRound: { private: true, round: 1, closed: "everyone", outcomes: [{ result: "refused" }] },
  });
  expect(view("ada").turn).not.toHaveProperty("yours");
  expect(seen(view("bo"))).not.toContain(planted);
  expect(view("bo").lastRound?.outcomes).toMatchObject([{ result: "none" }]);
});

it("lets a player change or withdraw until the close, and says what a closed round came to", async () => {
  const { world, clock, act, give, view, holder } = await table(night);
  await give("ada", [take(AXE)]);
  expect((await act("ada", { kind: "game-withdraw", round: 1 })).refusal).toBeUndefined();
  expect(view("ada").turn).toMatchObject({ done: false });
  await give("bo", []);
  await give("ada", [take(AXE)]);
  await give("ada", [take(HAMMER)]);
  expect(view("ada").turn).not.toHaveProperty("closed");
  await give("cal", []);
  expect(holder(HAMMER)).toBeUndefined();
  expect((await give("bo", [take(AXE)])).refusal).toMatchObject({
    code: "round-closed",
    reason: "Round 1 is being settled. What you gave before stands.",
  });
  await world.alarm(clock, NOW);
  expect([holder(HAMMER), holder(AXE)]).toEqual([PLAYERS.ada, undefined]);
  expect((await give("ada", [take(AXE)])).refusal).toMatchObject({
    code: "round-closed",
    reason:
      "Round 1 closed because everyone's orders were in. Your take was carried out. Round 2 is open now.",
  });
  expect((await give("ada", [], 3)).code).toBe("round-not-open");
  // What the phase does not take is refused at once, to whoever gave it.
  expect((await give("ada", [{ type: "visitor.say", payload: { text: "hi" } }], 2)).code).toBe(
    "orders-invalid",
  );
  expect((await give("ada", [north, north, north], 2)).code).toBe("orders-invalid");
});

it("waits its whole deadline for a player who is away, reminds once, and then settles", async () => {
  const { world, clock, give, view, act, holder } = await table(
    { ...night, missing: "leave" },
    never,
    ["ada", "bo", "cal"],
    { game: { players: { min: 2, max: 3 } } },
  );
  await give("ada", []);
  await give("bo", []);
  await world.alarm(clock, NOW);
  world.stepOut();
  await give("ada", [take(HAMMER)], 2);
  await give("cal", [], 2);
  expect(news(await world.alarm(clock, NOW + BigInt(DAY)))).toEqual([]);
  expect(news(await world.alarm(clock, NOW + BigInt(2 * DAY)))).toEqual(["reminder"]);
  expect(news(await world.alarm(clock, CLOSES - 1n))).toEqual([]);
  expect(view("ada").turn).toMatchObject({ round: 2, deadline: String(CLOSES) });
  expect((await give("ada", [], 2, CLOSES)).code).toBe("round-closed");
  await world.alarm(clock, CLOSES);
  expect(holder(HAMMER)).toBe(PLAYERS.ada);
  expect(view("ada").players.map(({ status }) => status)).toEqual([
    "playing",
    "gave-up",
    "playing",
  ]);
  const second = CLOSES + BigInt(3 * DAY);
  expect(view("ada").turn).toMatchObject({ round: 3, deadline: String(second) });
  expect((await act("bo", { kind: "game-withdraw", round: 3 })).code).toBe("not-playing");
});

it("times and reminds of the round after one nobody gave anything for", async () => {
  const { world, clock, view } = await table(night);
  await world.alarm(clock, CLOSES);
  await world.alarm(clock, CLOSES);
  const closes = CLOSES + BigInt(3 * DAY);
  expect(view("ada").turn).toMatchObject({ round: 2, deadline: String(closes) });
  expect(news(await world.alarm(clock, CLOSES + BigInt(2 * DAY)))).toEqual(["reminder"]);
  await world.alarm(clock, closes);
  expect(view("ada")).toMatchObject({
    turn: { round: 3 },
    lastRound: { round: 2, closed: "time" },
  });
});

it("goes from a settled round to an ordered turn with its own holder, and back to the next round", async () => {
  const ordered = { id: "talk", rule: "ordered", first: 1, end: { count: 1 }, deadlineMs: DAY };
  const { world, clock, act, give, view } = await table([night, ordered], never, ["ada", "bo"]);
  await give("bo", [take(AXE)]);
  await give("ada", []);
  const settled = await world.alarm(clock, NOW);
  const begun = settled.events
    .map(({ payload }) => (payload as { fact?: Record<string, unknown> }).fact)
    .filter((fact) => fact?.action === "game-turn");
  // The settled acts are the round's, and count for nobody's turn after it.
  expect(begun).toMatchObject([
    { beginsTurn: true, turn: { phase: "talk", seats: [], holder: { personaId: PLAYERS.ada } } },
  ]);
  expect(view("bo").turn).toMatchObject({
    id: "talk",
    player: { id: PLAYERS.ada, you: false },
    deadline: String(NOW + BigInt(DAY)),
  });
  expect((await act("bo", { kind: "game-pass" })).code).toBe("out-of-turn");
  expect((await act("bo", { kind: "game-withdraw", round: 1 })).code).toBe("round-closed");
  await act("ada", { kind: "game-pass" });
  expect(view("bo").turn).toMatchObject({ player: { you: true } });
  const last = await act("bo", { kind: "game-pass" });
  expect(JSON.stringify(last.events.map(({ payload }) => payload as object))).toContain(
    '"news":"opened"',
  );
  expect(view("ada").turn).toMatchObject({ id: "night", round: 2, of: 2 });
  expect(world.state().games!.open[0]!.turn).not.toHaveProperty("holder");
});

it("settles competing loose bars by either the board or the target", async () => {
  const chair = "beacon.chair";
  const chest = "beacon.chest";
  const desk = "beacon.desk";
  const bar = (objectId: string, targetId: string) => ({
    type: "visitor.bar",
    payload: { objectId, targetId },
  });
  const source = await editVisitorPolicy(await buildVisitorWorldSource(), (policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === desk ? { ...item, targetUses: ["open"], visitorUses: ["open"] } : item,
    ),
  }));
  source.manifest.facts = [chair, HAMMER].flatMap((subject) => [
    { subject, fact: "material", status: "confirmed", value: "oak" },
    { subject, fact: "size", status: "confirmed", value: "armful" },
  ]);
  const kinds = ["bar"];
  for (const [conflicts, other] of [
    ["none", bar(chair, desk)],
    ["lot", bar(HAMMER, chest)],
  ] as const) {
    const { world, give, clock, view } = await table(
      { ...night, conflicts, orders: { most: 1, kinds } },
      never,
      ["ada", "bo"],
      { source, turns: { acts: kinds, pieces: [chair, chest, desk, HAMMER] } },
    );
    expect((await give("ada", [bar(chair, chest)])).refusal).toBeUndefined();
    expect((await give("bo", [other])).refusal).toBeUndefined();
    await world.alarm(clock, NOW);
    const results = (["ada", "bo"] as const).map((who) => view(who).lastRound!.outcomes[0]!.result);
    expect(results.toSorted()).toEqual(
      conflicts === "none" ? ["clashed", "clashed"] : ["clashed", "done"],
    );
    for (const who of ["ada", "bo"] as const) {
      const outcome = view(who).lastRound!.outcomes[0]!;
      expect(outcome.clash).toEqual({
        rule: conflicts,
        things: [conflicts === "none" ? chair : chest],
      });
      const hidden = conflicts === "none" ? { ada: desk, bo: chest } : { ada: HAMMER, bo: chair };
      expect(JSON.stringify(outcome)).not.toContain(hidden[who]);
    }
    expect(world.state().fastenings?.bars ?? []).toHaveLength(conflicts === "none" ? 0 : 1);
  }
});

it("settles the same orders the same way whoever sent first, by the declared clash rule", async () => {
  async function settled(conflicts: string, sending: readonly Player[]) {
    const { world, clock, give, view, holder } = await table({ ...night, conflicts });
    const orders = {
      ada: [take(HAMMER), take(AXE)],
      bo: [take(HAMMER), north],
      cal: [take(AXE), drop(AXE)],
    } as Record<Player, object[]>;
    for (const who of sending) await give(who, orders[who]);
    const { events } = await world.alarm(clock, NOW);
    const facts = events.map(({ type, payload, causationId }) => [type, payload, !!causationId]);
    return {
      facts,
      hammer: holder(HAMMER),
      axe: holder(AXE),
      results: (["ada", "bo", "cal"] as const).map((who) =>
        view(who).lastRound!.outcomes.map(({ result }) => result),
      ),
    };
  }
  const orders = [
    ["ada", "bo", "cal"],
    ["cal", "bo", "ada"],
  ] as const;
  const [none, first, lot] = await Promise.all(
    ["none", "first", "lot"].map(async (rule) => {
      const [one, two] = await Promise.all(orders.map((sending) => settled(rule, sending)));
      expect(two).toEqual(one);
      return one!;
    }),
  );
  // Both reached for the hammer: neither has it, and in the next step the axe is put down before it is taken.
  expect(none).toMatchObject({
    hammer: undefined,
    axe: PLAYERS.ada,
    results: [
      ["clashed", "done"],
      ["clashed", "done"],
      ["done", "done"],
    ],
  });
  expect(first).toMatchObject({
    hammer: PLAYERS.ada,
    results: [
      ["done", "done"],
      ["clashed", "done"],
      ["done", "done"],
    ],
  });
  // A lot gives the hammer to one of the two, and by the same orders always to the same one.
  expect([PLAYERS.ada, PLAYERS.bo]).toContain(lot!.hammer);
  expect(lot!.results.map(([one]) => one).toSorted()).toEqual(["clashed", "done", "done"]);
});

// Who bid or picked what, and what each rule makes of it. Options are named, never their votes.
it.each([
  {
    choose: {
      by: "vote",
      options: [
        { id: "n", name: "North" },
        { id: "s", name: "South" },
      ],
    },
    given: ["n", "s", "s"],
    results: [{ option: "s", name: "South" }],
    says: ["Your vote: South was chosen.", "Your vote: South was chosen."],
  },
  {
    choose: { by: "bid", most: 100 },
    given: ["7", "40", "12"],
    results: [{ by: { id: PLAYERS.bo }, amount: 40 }],
    says: ["Your bid came to nothing: another bid was higher.", "Your bid: 40 won."],
  },
  {
    choose: {
      by: "pick",
      options: [
        { id: "n", name: "North" },
        { id: "s", name: "South" },
      ],
    },
    given: ["n", "s", "s"],
    results: [{ option: "n", name: "North", by: { id: PLAYERS.ada } }],
    says: [
      "Your pick: North is yours.",
      "Your pick came to nothing: another player picked South too.",
    ],
  },
])("settles a round from one $choose.by each", async ({ choose: asks, given, results, says }) => {
  const { world, clock, choose, view } = await table({ ...choosing, choose: asks });
  expect((await choose("ada", "101")).code).toBe("orders-invalid");
  for (const [at, who] of (["ada", "bo", "cal"] as const).entries())
    expect((await choose(who, given[at]!)).refusal).toBeUndefined();
  expect(view("bo").turn).toMatchObject({ yours: { private: true, choice: given[1] } });
  await world.alarm(clock, NOW);
  expect(view("ada").chosen).toMatchObject([{ phase: "night", round: 1, results }]);
  expect(view("ada").chosen![0]!.results).toHaveLength(results.length);
  expect(
    (["ada", "bo"] as const).map((who) => view(who).lastRound!.outcomes.map((one) => one.says)),
  ).toEqual(says.map((one) => [one]));
});

it("breaks a tied vote by the declared rule, and ends a game on what was chosen", async () => {
  const options = [
    { id: "n", name: "North" },
    { id: "s", name: "South" },
  ];
  const won = { is: "chosen", phase: "night", option: "n" };
  const tie = async (conflicts: string, [bos, adas] = ["s", "n"]) => {
    const phase = { ...choosing, conflicts, choose: { by: "vote", options } };
    const { world, clock, choose, games } = await table(phase, won, ["ada", "bo"]);
    await choose("bo", bos!);
    await choose("ada", adas!);
    const { events } = await world.alarm(clock, NOW);
    const told = events.filter(({ payload }) => (payload as any).fact?.news);
    return { ...games("ada"), opened: told.length };
  };
  expect(await tie("none")).toMatchObject({
    playing: [{ chosen: [{ results: [] }] }],
    opened: 1,
  });
  // Ada joined first, so theirs is the first vote, wherever its option is listed.
  expect(await tie("first", ["n", "s"])).toMatchObject({
    playing: [{ chosen: [{ results: [{ name: "South" }] }] }],
  });
  // Nobody is told of a next round in a game that has ended.
  expect(await tie("first")).toMatchObject({ playing: [], ended: [{ name: "End" }], opened: 0 });
});

it("takes one side's or one table's orders from its longest player alone", async () => {
  const { world, clock, give, act, view } = await table(
    { ...night, from: "leader" },
    never,
    ["ada", "bo", "cal"],
    { game: { players: { min: 1, max: 3 } } },
  );
  expect((await give("bo", [])).code).toBe("not-ordering");
  expect(view("bo").turn).toMatchObject({ asked: false, of: 1 });
  const left = await act("ada", { kind: "game-give-up" });
  expect(left.refusal).toBeUndefined();
  expect(view("cal").turn).toMatchObject({ round: 1, of: 0 });
  await world.alarm(clock, NOW);
  expect(view("bo").turn).toMatchObject({ round: 2, asked: true, of: 1 });
  const waiting = view("cal");
  expect((await give("bo", [], 2)).refusal).toBeUndefined();
  expect(view("cal")).toEqual(waiting);
  await world.alarm(clock, NOW);
  expect(view("cal").lastRound).toMatchObject({ round: 2, closed: "everyone" });
});

it.each([
  { by: "pick", bos: "n", won: [{ by: { id: PLAYERS.bo } }] },
  // One vote each: Bo joined before Cal, though their option is listed last.
  { by: "vote", bos: "s", won: [{ option: "s" }] },
])("settles a $by by the order a side's new leader joined in", async ({ by, bos, won }) => {
  const sides = ["north", "south"].map((id, at) => ({
    ...{ id, name: id, capacity: 2 - at, holds: {}, onAbandon: { kind: "hold" } },
  }));
  const pick = { by, options: ["n", "s"].map((id) => ({ id, name: id })) };
  const { world, clock, act, choose, view } = await table(
    { ...choosing, from: "leader", conflicts: "first", choose: pick },
    never,
    [],
    { game: { start: { on: "players" }, players: { min: 3, max: 3 }, sides } },
  );
  for (const who of ["ada", "bo", "cal"] as const) await world.join(who);
  const start = { kind: "game-start", game: "valleys", sideId: "north" };
  await world.act("ada", "visitor.commons", { action: start }, clock);
  for (const [who, sideId] of [
    ["bo", "north"],
    ["cal", "south"],
  ] as const) {
    await act("ada", { kind: "game-invite", personaId: PLAYERS[who], sideId });
    expect((await act(who, { kind: "game-join" })).refusal).toBeUndefined();
  }
  // Bo succeeds Ada only at the next opening, even though Cal has yet to choose.
  await act("ada", { kind: "game-give-up" });
  expect((await choose("bo", bos)).code).toBe("not-ordering");
  await choose("cal", "n");
  await world.alarm(clock, NOW);
  expect(view("bo").turn).toMatchObject({ round: 2, asked: true });
  await choose("cal", "n", 2);
  expect((await choose("bo", bos, 2)).refusal).toBeUndefined();
  await world.alarm(clock, NOW);
  expect(view("cal").chosen).toMatchObject([{ results: won }]);
});

it("settles what a closed round holds though its players give the game up before it does", async () => {
  const { world, clock, act, give, view, games, holder } = await table(night, never, ["ada", "bo"]);
  await give("ada", [take(HAMMER)]);
  await give("bo", [take(AXE)]);
  expect(view("ada").turn).not.toHaveProperty("closed");
  for (const who of ["ada", "bo"] as const)
    expect((await act(who, { kind: "game-give-up" })).refusal).toBeUndefined();
  await world.alarm(clock, NOW);
  expect([holder(HAMMER), holder(AXE)]).toEqual([PLAYERS.ada, PLAYERS.bo]);
  expect(games("ada").ended).toMatchObject([{ ending: "gave-up" }]);

  // After the only leader leaves, the empty round can outlive the other players too.
  const empty = await table({ ...night, from: "leader" }, never, ["ada", "bo"], {
    game: { players: { min: 1, max: 2 } },
  });
  for (const who of ["ada", "bo"] as const)
    expect((await empty.act(who, { kind: "game-give-up" })).refusal).toBeUndefined();
  await empty.world.alarm(empty.clock, NOW);
  expect(empty.games("bo").ended).toMatchObject([{ ending: "gave-up" }]);

  // Between its deadline and its settlement the round is closed too.
  const late = await table(night);
  await late.give("ada", [take(HAMMER)]);
  const leave = { kind: "game-give-up" };
  expect((await late.act("ada", leave, CLOSES)).code).toBe("round-closed");
  await late.world.alarm(late.clock, CLOSES);
  expect(late.holder(HAMMER)).toBe(PLAYERS.ada);
  expect((await late.act("ada", leave, CLOSES)).refusal).toBeUndefined();
});

it("keeps whoever missed a round that holds their seat, however short a time ends a side", async () => {
  const sides = ["north", "south"].map((id) => ({
    ...{
      id,
      name: id,
      capacity: 1,
      holds: {},
      onAbandon: { kind: "dissolve", property: "release" },
    },
  }));
  const { world, clock, act, give, view } = await table(night, never, [], {
    game: { start: { on: "players" }, players: { min: 2, max: 2 }, sides, abandonAfterMs: 1000 },
  });
  for (const who of ["ada", "bo"] as const) await world.join(who);
  const start = { kind: "game-start", game: "valleys", sideId: "north" };
  expect(
    (await world.act("ada", "visitor.commons", { action: start }, clock)).code,
  ).toBeUndefined();
  await act("ada", { kind: "game-invite", personaId: PLAYERS.bo, sideId: "south" });
  expect((await act("bo", { kind: "game-join" })).refusal).toBeUndefined();
  // Bo did nothing for far longer than the limit while the round waited for them.
  const open = world.state().games!.open[0]!;
  world.openGame({ ...open, players: open.players.map((one) => ({ ...one, activeAt: 0n })) });
  await give("ada", []);
  await world.alarm(clock, CLOSES);
  expect(view("ada").players.map(({ status }) => status)).toEqual(["playing", "playing"]);
  expect(view("bo").turn).toMatchObject({ round: 2 });
});

const chess = {
  ...{ id: "chess", name: "Chess", about: "In turn.", start: { on: "world" } },
  players: { min: 1, max: 3 },
  turns: {
    ...{ acts: ["take", "drop"], pieces: [AXE], leaveOnExit: false },
    phases: [{ id: "go", rule: "ordered", end: { count: 1 } }],
  },
  endings: [
    { id: "end", name: "End", how: "Wait.", says: "Over.", when: never, result: "neither" },
  ],
};

it("counts each settled order in another game's turns before the next is judged", async () => {
  const both = { ...chess, turns: { ...chess.turns, pieces: [AXE, HAMMER] } };
  const settled = async (orders: Partial<Record<Player, object[]>>) => {
    const { world, clock, give, view, games } = await table(night, never, ["ada", "bo"], {
      ...{ others: [both], turns: { pieces: ["beacon.lamp"] } },
    });
    for (const who of ["ada", "bo"] as const) await give(who, orders[who] ?? []);
    const { events } = await world.alarm(clock, NOW);
    return {
      results: (["ada", "bo"] as const).map((who) =>
        view(who).lastRound!.outcomes.map(({ result }) => result),
      ),
      turn: games("ada").playing[1]!.turn,
      seats: world.state().games!.open[1]!.turn!.seats,
      told: events.filter(({ payload }) => {
        const { fact } = payload as { fact?: { action: string; gameId: string } };
        return fact?.action === "game-turn" && fact.gameId === "game-2";
      }),
    };
  };
  // Ada's turn at chess ends with the first act, so the second is out of turn.
  const greedy = await settled({ ada: [take(AXE), drop(AXE)] });
  expect(greedy.results[0]).toEqual(["done", "refused"]);
  expect(greedy.seats).toMatchObject([{ personaId: PLAYERS.ada, acts: 1 }]);
  expect(greedy.turn).toMatchObject({ player: { id: PLAYERS.bo } });
  expect(greedy.told).toMatchObject([{ payload: { fact: { beginsTurn: true } } }]);
  // Bo's act ends the first round of turns, and Ada's second order is the first of the next.
  const fair = await settled({ ada: [take(AXE), drop(AXE)], bo: [take(HAMMER)] });
  expect(fair.results).toEqual([["done", "done"], ["done"]]);
  expect(fair.seats).toMatchObject([{ personaId: PLAYERS.ada, acts: 1 }]);
  expect(fair.told).toMatchObject([
    { payload: { fact: { beginsTurn: true, turn: { holder: { personaId: PLAYERS.bo } } } } },
  ]);
});

it("credits fair tests to each player under sealed orders, following and standing tasks", async () => {
  const tests = [
    { ...swingTest, id: "climb", act: { kind: "moved", spaceId: "beacon.gallery" } },
    { ...swingTest, id: "ear", act: { kind: "sensed", sense: "listen" } },
    { ...swingTest, id: "take", act: { kind: "pickup", objectId: HAMMER } },
  ];
  const points = tests.map(({ id }) => ({
    id,
    worth: 1,
    when: { is: "tried", test: id, result: "fair" },
  }));
  for (const sealed of [true, false]) {
    const { world, clock, act, give } = await table(
      sealed ? night : undefined,
      never,
      ["ada", "bo", "cal"],
      {
        game: {
          start: { on: "players" },
          tests,
          score: { name: "Trials", points },
        },
      },
    );
    const action = { kind: "game-start", game: "valleys" };
    expect((await world.act("ada", "visitor.commons", { action }, clock)).refusal).toBeUndefined();
    for (const who of ["bo", "cal"] as const) {
      await act("ada", { kind: "game-invite", personaId: PLAYERS[who] });
      expect((await act(who, { kind: "game-join" })).refusal).toBeUndefined();
    }
    if (sealed) {
      await give("ada", [take(HAMMER), north]);
      await give("bo", [north]);
      await give("cal", []);
    } else {
      await world.act("bo", "visitor.stand", {
        instruction: { kind: "follow", personaId: PLAYERS.ada },
      });
      await world.act("cal", "visitor.stand", { instruction: { kind: "task", task: "listen" } });
    }
    const result = sealed
      ? await world.alarm(clock, NOW)
      : await world.act("ada", north.type, north.payload);
    const later = sealed
      ? []
      : (
          await world.act("ada", "world.advance", {
            targetTime: world.now() + 1n,
            maxInputs: 64,
            maxEvents: 1024,
          })
        ).events;
    const earned = world.state().games!.open[0]!.players.map((p) => p.awarded);
    expect(earned).toEqual(
      sealed ? [["climb", "take"], ["climb"], []] : [["climb"], ["climb"], ["ear"]],
    );
    const tries = [...result.events, ...later].flatMap(({ payload, attribution }) => {
      const { fact } = payload as {
        fact?: { action: string; personaId: string; test: string; source: string };
      };
      return fact?.action === "game-try"
        ? [[attribution.personaId, fact.personaId, fact.test, fact.source]]
        : [];
    });
    expect(tries).toHaveLength(3);
    expect(tries).toContainEqual([PLAYERS.bo, PLAYERS.bo, "climb", "fair-default"]);
  }
});

it("names the player whose sealed pickup ended play", async () => {
  const { world, clock, give, games } = await table(night, { is: "player-holds", thing: HAMMER }, [
    "ada",
    "bo",
  ]);
  await give("ada", [take(AXE), take(HAMMER)]);
  await give("bo", []);
  await world.alarm(clock, NOW);
  expect(games("ada").ended[0]?.actor?.id).toBe(PLAYERS.ada);
  expect(games("bo").ended[0]).not.toHaveProperty("actor");
});

it("credits the last required sealed act across alternative conditions", async () => {
  const when = {
    is: "any",
    of: [
      { is: "player-holds", thing: AXE },
      {
        is: "all",
        of: [
          { is: "acted", act: "pickup", thing: HAMMER },
          { is: "dropped", thing: HAMMER },
        ],
      },
    ],
  };
  const { world, clock, give, games } = await table(night, never, ["ada", "bo"], {
    game: {
      endings: [
        { id: "end", name: "End", how: "Both.", says: "Done.", when, who: "all", result: "win" },
      ],
    },
  });
  await give("ada", [take(AXE)]);
  await give("bo", [take(HAMMER), drop(HAMMER)]);
  await world.alarm(clock, NOW);
  expect(world.state().games!.ended[0]?.source).toMatchObject({
    personaId: PLAYERS.bo,
    act: "drop",
  });
  expect(games("bo").ended[0]?.actor?.id).toBe(PLAYERS.bo);
  expect(games("ada").ended[0]).not.toHaveProperty("actor");
});

it("keeps a settled order to its own game's named rules, and agreeing to stop as well", async () => {
  const when = { is: "player-holds", thing: AXE };
  const rules = ["take", "game-agree"].map((act) => ({ id: `axe-${act}`, act, when }));
  const { world, clock, act, give, view, holder } = await table(night, never, ["ada", "bo"], {
    game: { actRules: rules },
    turns: { acts: ["drop", "take", "move", "game-agree"] },
  });
  expect((await act("ada", { kind: "game-agree" })).code).toBe("game-rule");
  await give("ada", [take(HAMMER), north]);
  await give("bo", []);
  await world.alarm(clock, NOW);
  expect(holder(HAMMER)).toBeUndefined();
  expect(view("ada").lastRound!.outcomes).toMatchObject([
    { result: "refused", why: "That move does not meet the conditions of this game." },
    { result: "done" },
  ]);
});

it("names an order as its phase does, whatever else the game's acts could call it", async () => {
  const rule = { id: "axe-first", act: "take", when: { is: "player-holds", thing: AXE } };
  const { world, clock, give, view, holder } = await table(night, never, ["ada", "bo"], {
    game: { actRules: [rule] },
    turns: { acts: ["pickup", "drop", "take", "move"] },
  });
  await give("ada", [take(HAMMER)]);
  await give("bo", []);
  await world.alarm(clock, NOW);
  expect(holder(HAMMER)).toBeUndefined();
  expect(view("ada").lastRound!.outcomes).toMatchObject([
    {
      kind: "take",
      result: "refused",
      why: "That move does not meet the conditions of this game.",
    },
  ]);
});

it("puts whoever an order takes out of another game's space out of that game for the next", async () => {
  const settled = async (phases: object[], orders: object[], min = 1) => {
    const room = {
      ...{ ...chess, space: "beacon.hall", players: { min, max: 3 } },
      turns: { ...chess.turns, acts: ["take", "drop", "move"], leaveOnExit: true, phases },
    };
    const phase = { ...night, orders: { ...night.orders, most: 3 } };
    const { world, clock, give, view } = await table(phase, never, ["ada", "bo"], {
      ...{ others: [room], turns: { pieces: ["beacon.lamp"] } },
    });
    await give("ada", orders);
    await give("bo", []);
    await world.alarm(clock, NOW);
    const { open, ended } = world.state().games!;
    return {
      ended,
      results: view("ada").lastRound!.outcomes.map(({ result }) => result),
      why: view("ada").lastRound!.outcomes.at(-1)!.why,
      room: open.find(({ game }) => game === "chess"),
    };
  };
  const long = [{ id: "go", rule: "ordered", end: { count: 3 } }];
  const status = ["gave-up", "playing"];
  const left = await settled(long, [take(AXE), north, drop(AXE)]);
  expect(left.results).toEqual(["done", "done", "refused"]);
  expect(left.why).toBe("Only players may act on this game's pieces.");
  expect(left.room!.players.map((one) => one.status)).toEqual(status);
  expect(left.room!.turn).toMatchObject({ holder: { personaId: PLAYERS.bo } });
  // Coming back does not undo it.
  const back = await settled(long, [north, south, take(AXE)]);
  expect(back.results).toEqual(["done", "done", "refused"]);
  expect(back.room!.players.map((one) => one.status)).toEqual(status);
  // What was done before leaving still counts: it ended the first phase.
  const phases = [
    { id: "first", rule: "free", end: { act: "take" } },
    { id: "second", rule: "ordered", end: { count: 1 } },
  ];
  const kept = await settled(phases, [take(AXE), north]);
  expect(kept.room!.turn).toMatchObject({ phase: "second", holder: { personaId: PLAYERS.bo } });
  // A game left with too few is over, so its pieces are free again.
  const ended = await settled(long, [take(AXE), north, drop(AXE)], 2);
  expect(ended.results).toEqual(["done", "done", "done"]);
  expect(ended.room).toBeUndefined();
  expect(ended.ended).toMatchObject([{ game: "chess", ending: "gave-up" }]);
});

it("settles all of a round whose own player leaves its space, and then goes on without them", async () => {
  const { world, clock, give } = await table(night, never, ["ada", "bo"], {
    ...{
      game: { space: "beacon.hall", players: { min: 1, max: 3 } },
      turns: { leaveOnExit: true },
    },
  });
  await give("ada", []);
  await world.alarm(clock, NOW);
  await give("ada", [north, south], 2);
  await give("bo", [take(AXE)], 2);
  await world.alarm(clock, NOW);
  const [open] = world.state().games!.open;
  expect(open!.players.map((one) => one.status)).toEqual(["gave-up", "playing"]);
  expect(open!.turn).toMatchObject({ round: 3, waits: true, seats: [{ personaId: PLAYERS.bo }] });
  expect(open!.told!.map(({ outcomes }) => outcomes.map(({ result }) => result))).toEqual([
    ["done"],
  ]);
});

it("ends a game whose closed round takes everyone out with the loss of each of them", async () => {
  const settled = async (missing: string, players: Player[]) => {
    const { world, clock, give } = await table({ ...night, missing }, never, players, {
      game: { space: "beacon.hall", players: { min: 2, max: 3 } },
      turns: { leaveOnExit: true },
    });
    if (players.length === 3) {
      await give("ada", []);
      await give("bo", []);
      await world.alarm(clock, NOW);
    }
    for (const who of ["ada", "bo"] as const)
      await give(who, [north], players.length === 3 ? 2 : 1);
    await world.alarm(clock, CLOSES);
    return world
      .state()
      .games!.ended.map(({ ending, players: all }) => [ending, all.map(({ result }) => result)]);
  };
  expect(await settled("hold", ["ada", "bo"])).toEqual([["gave-up", ["loss", "loss"]]]);
  // Whoever gave nothing leaves too, which alone does not end it before the others have left.
  expect(await settled("leave", ["ada", "bo", "cal"])).toEqual([
    ["gave-up", ["loss", "loss", "loss"]],
  ]);
});

it("keeps a round whose time is up in play until its orders settle, whoever an earlier one takes out", async () => {
  const room = {
    ...{ ...chess, space: "beacon.hall", players: { min: 2, max: 3 } },
    turns: { acts: ["take", "drop", "move"], pieces: [AXE], leaveOnExit: true, phases: [night] },
  };
  const phase = { ...night, orders: { ...night.orders, most: 3 } };
  const { world, clock, give, act, view, holder } = await table(phase, never, ["ada", "bo"], {
    ...{ others: [room], turns: { pieces: ["beacon.lamp"] } },
  });
  await give("ada", [north, south, take(AXE)]);
  const orders = { kind: "game-orders", gameId: "game-2", round: 1, orders: [take(AXE)] };
  expect((await act("bo", orders)).refusal).toBeUndefined();
  await world.alarm(clock, CLOSES);
  expect(view("ada").lastRound!.outcomes.map(({ result }) => result)).toEqual([
    "done",
    "done",
    "refused",
  ]);
  expect(holder(AXE)).toBe(PLAYERS.bo);
  expect(world.state().games!.ended).toMatchObject([{ game: "chess", ending: "gave-up" }]);
});

it("keeps what every pick came to, and each player's own outcome, after the game it ends", async () => {
  const options = ["n", "s", "e"].map((id) => ({ id, name: id.repeat(448) }));
  const phase = { ...choosing, conflicts: "all", choose: { by: "pick", options } };
  const won = { is: "chosen", phase: "night", option: "n" };
  const { world, clock, choose, games } = await table(phase, won);
  for (const [at, who] of (["ada", "bo", "cal"] as const).entries())
    await choose(who, options[at]!.id);
  await world.alarm(clock, NOW);
  const { playing, ended } = games("bo");
  expect(playing).toEqual([]);
  expect(ended[0]!.chosen![0]!.results.map(({ name, by }) => [name, by?.id])).toEqual(
    (["ada", "bo", "cal"] as const).map((who, at) => [options[at]!.name, PLAYERS[who]]),
  );
  expect(ended[0]!.lastRound).toMatchObject({
    private: true,
    outcomes: [{ says: `Your pick: ${options[1]!.name} is yours.` }],
  });
  // The state as others read it keeps no player's own outcome.
  const [told] = withoutSealed(world.state().games!).ended;
  expect(told).toHaveProperty("chosen");
  expect(told).not.toHaveProperty("told");
});

it("lets a round's orders move no piece of another game out of its turn", async () => {
  const turns = { pieces: [HAMMER] };
  const { world, clock, give, view, holder } = await table(night, never, ["ada", "bo"], {
    ...{ others: [chess], turns },
  });
  await give("ada", []);
  await give("bo", [take(AXE), take(HAMMER)]);
  await world.alarm(clock, NOW);
  // It is Ada's go at chess.
  expect(holder(AXE)).toBeUndefined();
  const { outcomes } = view("bo").lastRound!;
  expect(outcomes.map(({ result }) => result)).toEqual(["refused", "done"]);
});

it("counts one lock that two of them force as one thing", async () => {
  const lock = { id: "gate", kind: "lock", withstands: 1, fastened: true };
  const force = { type: "visitor.force", payload: { target: "north" } };
  const phase = { ...night, orders: { most: 1, kinds: ["force"] } };
  const forced = async (bos: object[]) => {
    const { world, clock, give, view } = await table(phase, never, ["ada", "bo"], {
      turns: { acts: ["force"] },
      policy: { fastenings: [{ ...lock, on: { spaceId: "beacon.hall", exit: "north" } }] },
    });
    await give("ada", [force]);
    await give("bo", bos);
    await world.alarm(clock, NOW);
    return (["ada", "bo"] as const).map((who) => view(who).lastRound!.outcomes[0]!.result);
  };
  expect(await forced([])).toEqual(["done", "none"]);
  expect(await forced([force])).toEqual(["clashed", "clashed"]);
});

it("takes no undo as an order: a player takes back their own act", async () => {
  const phase = { ...night, orders: { most: 1, kinds: ["undo"] } };
  await expect(table(phase, never, ["ada"], { turns: { acts: ["undo"] } })).rejects.toThrow(
    "expected an act a player can order",
  );
});

it("takes every kind of order a pack may name, and tells only its players how a game ended", async () => {
  const phase = { ...night, orders: { most: 1, kinds: ["brace", "care"] } };
  const { world, act, give } = await table(phase, never, ["ada", "bo"], {
    turns: { acts: ["brace", "care"] },
  });
  const orders = {
    brace: { objectId: AXE, exit: "north" },
    care: { action: { kind: "condition" } },
  };
  for (const [kind, payload] of Object.entries(orders))
    expect((await give("ada", [{ type: `visitor.${kind}`, payload }])).refusal).toBeUndefined();
  for (const who of ["ada", "bo"] as const) await act(who, { kind: "game-give-up" });
  expect((await give("bo", [])).refusal?.reason).toContain("That game has ended.");
  // Cal was never in it.
  await world.join("cal");
  expect((await give("cal", [])).refusal).toMatchObject({
    code: "unknown-game",
    reason: "There is no such game being played.",
  });
});

it("explains order clashes to both players using only their own operands", async () => {
  for (const named of [false, true]) {
    const { world, clock, give, view, holder } = await table(
      {
        ...night,
        conflicts: "first",
        orders: { ...night.orders, ...(named && { clashOn: "named" }) },
      },
      never,
      ["ada", "bo"],
    );
    // Bo cannot drop the unheld axe. Naming it still contests Ada's second pickup when opted in.
    await give("bo", [take(HAMMER), drop(AXE)]);
    await give("ada", [take(HAMMER), take(AXE)]);
    await world.alarm(clock, NOW);
    const ada = view("ada").lastRound!.outcomes;
    const bo = view("bo").lastRound!.outcomes;
    const clash = { rule: "first", things: [HAMMER] };
    expect(ada[0]).toEqual({
      kind: "take",
      result: "done",
      clash,
      says: "Your take clashed over beacon.hammer. Earlier joiners take priority. It was carried out.",
    });
    expect(bo[0]).toEqual({
      kind: "take",
      result: "clashed",
      clash,
      says: "Your take clashed over beacon.hammer. Earlier joiners take priority. It was stopped.",
    });
    expect(holder(AXE)).toBe(PLAYERS.ada);
    if (named) {
      const clash = { rule: "first", things: [AXE] };
      expect(ada[1]).toMatchObject({ result: "done", clash });
      expect(bo[1]).toMatchObject({ result: "clashed", clash });
      expect(JSON.stringify(ada)).not.toContain("drop");
    } else {
      expect(ada[1]).not.toHaveProperty("clash");
      expect(bo[1]?.result).toBe("refused");
    }
  }
});

it("plays authored orders for speech, whispers, waits and senses alongside named clashes", async () => {
  const kinds = ["take", "drop", "say", "whisper", "wait", "listen", "touch"];
  const { world, clock, give, view } = await table(
    { ...night, orders: { most: 6, kinds, clashOn: "named" } },
    never,
    ["ada", "bo"],
    {
      turns: { acts: kinds },
      policy: {
        standingSounds: [
          {
            id: "hum",
            spaceId: "beacon.hall",
            radius: 0,
            silentWhenBurningIn: ["beacon.gallery"],
            description: "A low hum.",
            stopped: "The hum stops.",
            returned: "The hum returns.",
          },
        ],
      },
    },
  );
  const whisper = {
    type: "visitor.whisper",
    payload: { text: "Only Bo.", recipient: { kind: "persona", personaId: PLAYERS.bo } },
  };
  expect((await give("ada", [{ type: "visitor.wait", payload: { minutes: 20 } }])).code).toBe(
    "orders-invalid",
  );
  expect((await give("ada", [{ type: "visitor.say", payload: { text: "" } }])).code).toBe(
    "orders-invalid",
  );
  const sent = await give("ada", [
    take(HAMMER),
    { type: "visitor.say", payload: { text: "Over here!" } },
    whisper,
    { type: "visitor.wait", payload: {} },
    { type: "visitor.sense", payload: { action: { kind: "listen" } } },
    { type: "visitor.sense", payload: { action: { kind: "touch" } } },
  ]);
  expect(sent.refusal).toBeUndefined();
  expect(sent.types).not.toContain("VisitorSpeech");
  expect((await give("bo", [drop(HAMMER)])).refusal).toBeUndefined();
  const before = world.now();
  const settled = await world.alarm(clock, NOW);
  expect(world.now()).toEqual(before);
  expect(view("ada").lastRound?.outcomes).toMatchObject([
    { kind: "take", result: "clashed", clash: { rule: "none", things: [HAMMER] } },
    ...["say", "whisper", "wait", "listen", "touch"].map((kind) => ({ kind, result: "done" })),
  ]);
  expect(view("ada").lastRound?.outcomes[4]?.says).toContain("A low hum.");
  expect(JSON.stringify(view("bo").lastRound)).not.toContain("A low hum.");
  expect(
    settled.events.filter((event) => event.type === "VisitorSpeech").map((event) => event.payload),
  ).toMatchObject([
    { kind: "say", text: "Over here!" },
    { kind: "whisper", text: "Only Bo.", recipientPersonaId: PLAYERS.bo, witnesses: [] },
    { kind: "emote", text: "stops to listen." },
    { kind: "emote", text: "feels around with their hands." },
  ]);
});

it("reports participation to players who pass, miss the deadline or have no seat", async () => {
  const { world, clock, give, view } = await table({ ...night, from: "leader" });
  await give("ada", []);
  await world.alarm(clock, NOW);
  expect(view("ada").lastRound).toMatchObject({
    participation: "empty",
    outcomes: [{ says: "You gave nothing for it. You chose to submit no orders." }],
  });
  await world.alarm(clock, CLOSES);
  expect(view("ada").lastRound).toMatchObject({
    round: 2,
    participation: "missed",
    outcomes: [{ says: "You missed the deadline." }],
  });
  for (const who of ["bo", "cal"] as const)
    expect(view(who).lastRound).toMatchObject({
      round: 2,
      private: true,
      participation: "unasked",
      outcomes: [{ says: "You were not asked to order." }],
    });
});

it("checks living requirements for each sealed order, follower and standing task", async () => {
  const deniedMove = {
    personaId: PLAYERS.bo,
    act: "move",
    code: "needs-piece",
    rule: "Required game pieces",
  };
  const climb = { kind: "moved", spaceId: "beacon.gallery" };
  const ear = { kind: "sensed", sense: "listen" };
  for (const sealed of [true, false]) {
    const { world, clock, give, view } = await table(
      sealed ? night : undefined,
      never,
      ["ada", "bo", "cal"],
      {
        policy: {
          standingSounds: [
            {
              id: "hum",
              spaceId: "beacon.hall",
              radius: 0,
              silentWhenBurningIn: ["beacon.gallery"],
              description: "A hum.",
              stopped: "Stops.",
              returned: "Returns.",
            },
          ],
        },
        game: {
          needs: [climb, ear].map((when) => ({ when, tool: HAMMER, refusal: "Bring the hammer." })),
        },
      },
    );
    if (sealed) {
      for (const [who, orders] of [
        ["ada", [take(HAMMER), north]],
        ["bo", [north]],
        ["cal", []],
      ] as const)
        expect((await give(who, [...orders])).refusal).toBeUndefined();
      const settled = await world.alarm(clock, NOW);
      expect(settled.append.projectionDelta).toMatchObject({
        refusals: [{ ...deniedMove, gameId: "game-1" }],
      });
      expect(view("bo").lastRound?.outcomes).toMatchObject([{ result: "refused" }]);
    } else {
      expect(
        (await world.act("ada", "visitor.mobility", take(HAMMER).payload)).refusal,
      ).toBeUndefined();
      expect(
        (
          await world.act("bo", "visitor.stand", {
            instruction: { kind: "follow", personaId: PLAYERS.ada },
          })
        ).refusal,
      ).toBeUndefined();
      expect(
        (await world.act("cal", "visitor.stand", { instruction: { kind: "task", task: "listen" } }))
          .refusal,
      ).toBeUndefined();
      const followed = await world.act("ada", north.type, north.payload);
      expect(followed.refusal).toBeUndefined();
      expect(followed.append.projectionDelta).toMatchObject({
        refusals: [{ ...deniedMove, cause: expect.any(String) }],
      });
      const later = await world.act("ada", "world.advance", {
        targetTime: world.now() + 1n,
        maxInputs: 64,
        maxEvents: 1024,
      });
      expect(later.append.projectionDelta).toMatchObject({
        refusals: [
          { ...deniedMove, personaId: PLAYERS.cal, act: "listen", cause: expect.any(String) },
        ],
      });
      expect(
        later.events.filter((e) => e.attribution.personaId === PLAYERS.cal).map((e) => e.type),
      ).toEqual(["visitor.standing"]);
    }
    expect(world.body("ada")?.spaceId).toBe("beacon.gallery");
    expect(world.body("bo")?.spaceId).toBe("beacon.hall");
  }
});
