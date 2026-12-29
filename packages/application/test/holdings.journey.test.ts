// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 4
// test-claim: A world deals a hand from its named random stream to whoever is in it and to a game's
//  players, takes a leaver's back under the pile and puts an ended game's away, live or decoded; a
//  game may score or end on a piece in the act that deals it; each move is one private event a replay
//  folds to the same state and takes no time, whoever is busy; and an owner's read says
//  every hand, is stored without one and settles nothing. Only residents who hear remember a play and its ending.
import { createWorldState, type HoldingFact, type WorldState } from "@clockgrove/domain";
import {
  holdingView,
  initializeNamedRandomStreams,
  serializeNamedRandomState,
  shuffleNamedRandomStream,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { scenarioInput, scenarios } from "../../kernel/test/weather-needs.scenario.js";
import {
  changesWorld,
  createTimelineClockPolicy,
  decodePartitionState,
  encodePartitionState,
  executeWorldCommand,
  LivePartition,
  replayVisitorEvent,
  VISITOR_HOLDING,
  type WorldCommandAppend,
  type WorldCommandStep,
} from "../src/index.js";
import { residentMemory } from "../src/world-command/resident-memory.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const base = await scenarioInput(scenarios.weather);
const behavior = base.pack.pack;
const unvisited = createWorldState(base.partition.state);
const spaceId = unvisited.entities.find(({ objectId }) => objectId === "den-mouth")!.spaceId;
const scope = {
  ...FIXTURE_SCOPE,
  tenantId: unvisited.tenantId,
  worldId: unvisited.worldId,
  timelineId: unvisited.timelineId,
  partitionId: unvisited.partitionId,
  spaceId,
};
const people = ["ada", "bo", "cal"].map((name) => ({
  principalId: scope.principalId,
  worldMembershipId: `${name}-member`,
  personaId: name,
}));
const [ada, bo, cal] = people as [Person, Person, Person];
type Person = (typeof people)[number];
const start = createWorldState({
  ...unvisited,
  visitors: people.map((who) => ({
    ...who,
    spaceId,
    placedBy: `${who.personaId}-joined`,
    turn: 1,
    discoveries: [],
    crossings: [],
  })),
} as never);
const stream = "cards";
const random = initializeNamedRandomStreams({ version: 1, seed: "holdings" }, [stream, "other"]);
const over = { name: "Over", says: "It is over.", result: "neither", others: "neither" };
const pieces = (...ids: string[]) => ids.map((id) => ({ id, name: id.toUpperCase() }));
const hand = { id: "hand", stream, pieces: pieces("a", "b", "c", "d", "e"), deal: 1 };
const spark = { id: "spark", stream, pieces: pieces("spark"), deal: 1, game: "flash" };
const seal = { id: "seal", stream, pieces: pieces("x", "y"), deal: 1, game: "g" };
const holdings = [
  { ...hand, outside: "count" },
  { ...seal, outside: "nothing" },
  { ...spark, outside: "nothing" },
];
const kept = { is: "any", of: ["x", "y"].map((piece) => ({ is: "player-holds-piece", piece })) };
const games = [
  {
    id: "g",
    name: "Game",
    about: "A game.",
    players: { min: 1, max: 4 },
    start: { on: "players" },
    atOnce: 1,
    // Nobody has a seal before the deal, which is no end of the game.
    endings: [
      { ...over, id: "open", how: "All played.", when: { is: "not", of: kept }, who: "any" },
    ],
    // One seal is dealt, so its holder scores as the game starts, before they can play it.
    score: { name: "Points", points: [{ id: "sealed", worth: 3, when: kept }] },
    givingUp: over,
    agreeing: over,
  },
  {
    id: "flash",
    name: "Flash",
    about: "Over at once.",
    players: { min: 1, max: 1 },
    start: { on: "players" },
    atOnce: 1,
    endings: [
      {
        ...over,
        id: "lit",
        how: "The spark is dealt.",
        when: { is: "player-holds-piece", piece: "spark" },
        who: "any",
      },
    ],
    givingUp: over,
    agreeing: over,
  },
];

function world(isLive: boolean, time?: "play", initial = start) {
  let live = new LivePartition({
    state: initial,
    schedules: base.schedules,
    randomState: serializeNamedRandomState(random),
  });
  let clockPolicy = createTimelineClockPolicy(
    {
      epoch: start.simulationTime,
      wallEpoch: "1970-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 60,
      decisionIntervalMs: 100n,
      ...(time && { time }),
    },
    start.simulationTime,
    0n,
  );
  let append!: WorldCommandAppend;
  let answer!: Awaited<ReturnType<typeof executeWorldCommand>>;
  const steppedOutBody = "out";
  const rooms = { spaces: [{ id: spaceId, exits: [] }], entities: [] };
  const policy = { ...rooms, games, holdings, steppedOutBody };
  const ports = {
    behavior: { behaviorFor: async () => behavior, visitorPolicyFor: async () => policy },
    visitors: { contentHash: behavior.contentHash, spaceDefinitions: [], policy },
    journal: {
      executeWorldCommand: async (_: unknown, run: WorldCommandStep) => {
        const { document } = live;
        append = run({
          document,
          ...(isLive && { live }),
          schedules: document.schedules,
          coveredHeadSequence: 0n,
          revision: document.state.revision,
          packContentHash: behavior.contentHash,
          visitorAnchor: spaceId,
          visitorListeners: (document.state.visitors ?? []).filter((one) => one.spaceId),
          ...(time && { players: document.state.visitors }),
          holdings: { possessions: [] },
          clockPolicy,
        } as never);
        const { state } = append;
        if (isLive) live.settle(state !== undefined);
        else if (state) live = new LivePartition(decodePartitionState(state));
        if (state) expect(encodePartitionState(live.document).stateHash).toBe(state.stateHash);
        clockPolicy = append.clockPolicy ?? clockPolicy;
        // As a stored outcome does, an earlier read's receipt has that read's own event.
        const events = append.events.map((event, at) => ({
          ...event,
          partitionSequence: BigInt(at + (earlier ? 0 : 1)),
        }));
        return { value: append.stableResult, events, projectionDelta: null };
      },
    },
  } as never;
  const request = fixtureRequest(scope, "act", []);
  let earlier = false;
  let acts = 0;
  let replayed: WorldState = initial;
  const act = async (who: Person, type: string, payload: object = {}) => {
    const visits = type.startsWith("visitor.");
    const person = { callerKind: "person", authentication: { method: "issuer-token" } };
    answer = await executeWorldCommand(
      {
        ...request,
        trustedWallTime: () => 0n,
        ...(visits && {
          authorization: { ...request.authorization, ...person },
          authorityDecision: {
            ...request.authorityDecision,
            inputs: {
              ...request.authorityDecision.inputs,
              ...person,
              ...who,
              grants: ["runtime:world-command"],
            },
          },
        }),
        command: {
          ...request.command,
          commandId: `act-${(acts += 1)}`,
          schemaVersion: 1,
          type,
          payload: { schemaVersion: 1, ...payload },
          expected: { partitionRevision: live.head.revision },
          attribution: { ...request.command.attribution, effectiveActorId: who.personaId, ...who },
        },
      } as never,
      ports,
    );
    // A replay of the journal, private events and all, holds the very hands the acts left.
    for (const event of append.events)
      if (changesWorld(event.type)) replayed = replayVisitorEvent(replayed, event as never);
    expect(replayed.privateHoldings).toEqual(live.document.state.privateHoldings);
    return append;
  };
  return {
    act,
    answered: () => answer.value,
    /** Whether the journal answers with an earlier act's receipt after stepping this one. */
    answersEarlier: (does: boolean) => {
      earlier = does;
    },
    commons: async (who: Person, action: object) => {
      const { stableResult, events } = await act(who, "visitor.commons", { action });
      const { status, refusal } = stableResult as { status: string; refusal?: { code: string } };
      return [refusal?.code ?? status, ...moved(events)];
    },
    clock: () => clockPolicy,
    /** Has this player still in the middle of an act of their own, on a clock that runs by itself. */
    busy: ({ personaId }: Person) => {
      const now = live.head.simulationTime;
      const busy = [{ personaId: personaId as never, until: now + 60_000n }];
      clockPolicy = { ...clockPolicy, shared: { start: now, busy } };
      return (now + 60_000n).toString();
    },
    head: () => live.head,
    drawn: () => live.document.randomState,
    of: (who: Person, holding = "hand") =>
      live.head.privateHoldings
        ?.find((deck) => deck.holding === holding)
        ?.hands.find(({ personaId }) => personaId === who.personaId)?.pieces,
  };
}

const moved = (events: WorldCommandAppend["events"]) =>
  events.flatMap(({ type, payload, privacyClass }) => {
    if (type !== VISITOR_HOLDING) return [];
    expect(privacyClass).toBe("operator_evidence");
    const fact = payload as HoldingFact;
    return [`${fact.action} ${fact.holding}${"by" in fact ? ` ${fact.by.personaId}` : ""}`];
  });

it.each([true, false])("deals, returns and puts away what is held unseen (live %s)", async (on) => {
  const { act, answered, answersEarlier, commons, head, of, drawn } = world(on);
  // The shuffle is the named stream's own next draws, and leaves the stream where it stopped.
  const ids = hand.pieces.map(({ id }) => id);
  // A read before anything is dealt deals nothing.
  const early = await act(ada, "ReadHoldings");
  expect(early.events.map(({ type }) => type)).toEqual(["HoldingsRead"]);
  expect(answered()).toMatchObject({ holdings: [] });
  expect(early).not.toHaveProperty("after");
  expect(head()).not.toHaveProperty("privateHoldings");
  const { order, randomState } = shuffleNamedRandomStream(random, stream, ids);
  const dealt = await act(ada, "ResumeWorld");
  expect(moved(dealt.events)).toEqual(["dealt hand ada", "dealt hand bo", "dealt hand cal"]);
  expect(dealt.stableResult).toMatchObject({ eventCount: 1 });
  expect([of(ada), of(bo), of(cal)]).toEqual([[order[0]], [order[1]], [order[2]]]);
  expect(head().privateHoldings).toMatchObject([{ pile: order.slice(3), hands: [{}, {}, {}] }]);
  expect(head().privateHoldings![0]!.hands[0]).toEqual({
    ...ada,
    for: "holder",
    pieces: [order[0]],
  });
  expect(drawn()).toBe(serializeNamedRandomState(randomState));

  // Another's piece, and one there is not, are refused alike; a piece goes only to someone here.
  const [mine, theirs] = [of(ada)![0]!, of(bo)![0]!];
  const show = (pieceId: string, personId: string) => ({ kind: "show", pieceId, personId });
  expect(await commons(ada, show(theirs, "cal"))).toEqual(["not-held"]);
  expect(await commons(ada, show("nothing", "cal"))).toEqual(["not-held"]);
  expect(await commons(ada, show(mine, "ada"))).toEqual(["absent"]);
  expect(await commons(ada, { ...show(mine, "bo"), kind: "pass" })).toEqual([
    "committed",
    "passed hand ada",
  ]);
  expect([of(ada), of(bo)]).toEqual([[], [theirs, mine]]);

  // A game deals its own players in, and nobody else; its end puts their pieces away.
  expect(await commons(ada, { kind: "game-start", game: "g" })).toEqual([
    "committed",
    "dealt seal ada",
  ]);
  expect(head().games!.open).toMatchObject([{ players: [{ score: 3, awarded: ["sealed"] }] }]);
  const [secret] = of(ada, "seal")!;
  expect(of(bo, "seal")).toBeUndefined();
  // Whoever has no hand still sees how many pieces the others hold, where the pack lets that be told.
  const seals = head().privateHoldings!.filter(({ holding }) => holding === "seal");
  const beside = [{ ...ada, name: "Ada" }];
  const seen = (outside: "count" | "nothing") =>
    holdingView([{ ...seal, outside }], seals, bo, beside);
  expect(seen("count")).toEqual({ pieces: [], others: [{ id: "ada", name: "Ada", count: 1 }] });
  expect(seen("nothing")).toBeUndefined();
  expect(await commons(ada, { ...show(secret!, "bo"), kind: "pass" })).toEqual(["not-playing"]);
  expect(await commons(ada, { kind: "play", pieceId: secret })).toEqual([
    "committed",
    "played seal ada",
    "cleared seal",
  ]);
  expect(head().games).toMatchObject({ open: [], ended: [{ ending: "open" }] });
  // A game its first hand ends is over in the act that started it, and leaves no hand.
  expect(await commons(ada, { kind: "game-start", game: "flash" })).toEqual([
    "committed",
    "dealt spark ada",
    "cleared spark",
  ]);
  expect(head().games!.ended.map(({ ending }) => ending)).toContain("lit");

  // The owner's read says every hand and the pile, and its record says neither.
  const read = await act(ada, "ReadHoldings");
  expect(read.events.map(({ type, payload }) => [type, payload])).toEqual([["HoldingsRead", {}]]);
  const named = (all: readonly string[]) => all.map((id) => ({ id, name: id.toUpperCase() }));
  expect(read.stableResult).not.toHaveProperty("holdings");
  expect(answered()).toMatchObject({
    holdings: [
      {
        holding: "hand",
        hands: [
          { ...ada, pieces: [] },
          { ...bo, pieces: named([theirs, mine]) },
          { ...cal, pieces: named([order[2]!]) },
        ],
        pile: named(order.slice(3)),
      },
    ],
  });

  // Hands just read are never told with the record of an earlier read.
  answersEarlier(true);
  await act(ada, "ReadHoldings");
  expect(answered()).toMatchObject({ status: "committed" });
  expect(answered()).not.toHaveProperty("holdings");
  answersEarlier(false);

  // Whoever leaves puts theirs under the pile; when nobody is left there is no deck.
  expect(moved((await act(bo, "visitor.leave")).events)).toEqual(["returned hand bo"]);
  expect(head().privateHoldings![0]!.pile).toEqual([...order.slice(3), theirs, mine]);
  await act(ada, "visitor.leave");
  expect(moved((await act(cal, "visitor.leave")).events)).toEqual(["cleared hand"]);
  expect(head()).not.toHaveProperty("privateHoldings");
});

it("keeps a hand for its player while they are out of play", async () => {
  const { act, head, of } = world(true, "play");
  await act(ada, "visitor.stand", { stepOut: true });
  const held = of(ada);
  expect(held).toHaveLength(1);
  expect(moved((await act(cal, "visitor.leave")).events)).toEqual(["returned hand cal"]);
  expect(head().visitors!.find(({ personaId }) => personaId === "ada")!.spaceId).toBeNull();
  expect(of(ada)).toEqual(held);
});

it.each([
  ["moves with play", "play"],
  ["runs by itself, though they are busy", undefined],
] as const)("shows, passes and plays a piece in no time where time %s", async (_, time) => {
  const { act, answered, busy, clock, commons, of } = world(true, time);
  await act(ada, "visitor.leave");
  if (!time) await act(ada, "ResumeWorld");
  for (const [who, kind, did] of [
    [bo, "show", "shown"],
    [bo, "pass", "passed"],
    [cal, "play", "played"],
  ] as const) {
    const until = time ? undefined : busy(who);
    const before = clock();
    const [pieceId] = of(who)!;
    const to = kind === "play" ? {} : { personId: "cal" };
    expect(await commons(who, { kind, pieceId, ...to })).toEqual([
      "committed",
      `${did} hand ${who.personaId}`,
    ]);
    expect(clock()).toBe(before);
    expect((answered() as { nextFreeAt?: string }).nextFreeAt).toBe(until);
  }
});

it("hears the last card and the game ending only with hearing", async () => {
  const anchor = start.entities.find((one) => one.objectId === "den-mouth")!;
  const actors = ["reader", "listener"];
  const initial = createWorldState({
    ...start,
    entities: [
      ...start.entities,
      ...actors.map((objectId) => ({
        ...anchor,
        objectId,
        archetypeId: `${objectId}@1`,
        conversationMode: "cognitive",
      })),
    ],
  } as never);
  const { act, of, head } = world(false, undefined, initial);
  await act(ada, "ResumeWorld");
  await act(ada, "visitor.commons", { action: { kind: "game-start", game: "g" } });
  const [pieceId] = of(ada, "seal")!;
  const state = head();
  const play = await act(ada, "visitor.commons", { action: { kind: "play", pieceId } });
  const policy = {
    actors,
    policyVersion: "senses@1",
    modality: "sound",
    modalities: {},
    liftMap: {
      spaces: [{ id: spaceId, exits: [] }],
      entities: [],
      facts: [
        { subject: "reader", fact: "senses", value: ["sight"] },
        { subject: "listener", fact: "senses", value: ["hearing"] },
      ],
    },
    policy: {
      version: 3,
      modalities: [{ modality: "sound", range: 1000 }],
      viewers: [],
      subscribers: [],
      attention: [],
      occlusions: [],
      access: [],
    },
  };
  const acting = {
    locked: { document: { state } },
    perception: { policy },
    request: { command: { commandId: "act-3" } },
  };
  const words = actors.map((id) =>
    residentMemory(acting as never, play, id).flatMap((entry) =>
      "words" in entry ? [entry.words] : [],
    ),
  );
  expect(words).toEqual([[], ["It is over.", `A visitor played the ${pieceId!.toUpperCase()}.`]]);
});
