// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 4
// test-claim: A game starts on an event of any committed command, a clock control and an earlier chunk
//  of an unfinished one included, by what the event refers to, a deed told, an amount
//  changed and a claim that lapsed included, and never by its words; it ends by who holds a thing in the world's state; a stopped world takes only its own due work; and a receipt says nothing of the games an act touched elsewhere.
import { createWorldState, eventRefersTo } from "@clockgrove/domain";
import { serializeNamedRandomState } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { scenarioInput, scenarios } from "../../kernel/test/weather-needs.scenario.js";
import {
  advanceDueWork,
  continueWorldCommand,
  createTimelineClockPolicy,
  decodePartitionState,
  decodeWorldContinuation,
  encodePartitionState,
  executeWorldCommand,
  LivePartition,
  type LockedPartitionState,
  playedClockPolicy,
  type TimelineClockPolicy,
  type WorldCommandAppend,
  type WorldCommandStep,
  withoutGames,
} from "../src/index.js";
import { refusedAfterTheEnd, withGames } from "../src/world-command/games.js";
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
const [ada, bo] = ["ada", "bo"].map((name) => ({
  principalId: scope.principalId,
  worldMembershipId: `${name}-member`,
  personaId: name,
}));
const start = createWorldState({
  ...unvisited,
  visitors: [{ ...ada, spaceId, placedBy: "ada-joined", turn: 1, discoveries: [], crossings: [] }],
} as never);
const over = { name: "Over", says: "It is over.", result: "neither", others: "neither" };
const game = (on: object, more: object = {}) => ({
  id: "g",
  name: "Game",
  about: "A game.",
  players: { min: 1, max: 4 },
  start: { on: "event", ...on },
  atOnce: 1,
  endings: [],
  givingUp: over,
  agreeing: over,
  ...more,
});

const genesis = {
  epoch: start.simulationTime,
  wallEpoch: "1970-01-01T00:00:00.000Z",
  simulationMillisecondsPerWallMillisecond: 60,
  decisionIntervalMs: 100n,
};

/** A world with `declared`, whose commands are stepped live or on the decoded partition. */
function world(declared: object, isLive: boolean, state = start, clock?: TimelineClockPolicy) {
  const document = {
    state,
    schedules: base.schedules,
    randomState: serializeNamedRandomState(base.randomState),
  };
  let live = new LivePartition(document);
  let clockPolicy = clock ?? createTimelineClockPolicy(genesis, start.simulationTime, 0n);
  let wall = 0n;
  let continuation: LockedPartitionState["continuation"];
  let append!: WorldCommandAppend;
  const policy = {
    spaces: [{ id: spaceId, exits: [] }],
    entities: [],
    games: [declared],
    actLengths: { leave: 60_000 },
  };
  const ports = {
    behavior: { behaviorFor: async () => behavior, visitorPolicyFor: async () => policy },
    mayStop: async () => true,
    wallTime: () => wall,
    visitors: { contentHash: behavior.contentHash, spaceDefinitions: [], policy },
    dueWork: { pendingWork: async () => ({ ...live.head, nextDueAt: null, continuation }) },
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
          holdings: { possessions: [] },
          visitorListeners: [{ ...ada, spaceId }],
          clockPolicy,
          ...(continuation && { continuation }),
        } as never);
        const { state, continuation: open } = append;
        if (isLive) live.settle(state !== undefined);
        else if (state) live = new LivePartition(decodePartitionState(state));
        if (state) expect(encodePartitionState(live.document).stateHash).toBe(state.stateHash);
        clockPolicy = append.clockPolicy ?? clockPolicy;
        continuation = open
          ? { commandId: open.commandId, record: decodeWorldContinuation(open) }
          : undefined;
        return { value: append.stableResult, events: [], projectionDelta: null };
      },
    },
  } as never;
  const request = fixtureRequest(scope, "act", []);
  let acts = 0;
  return {
    pass: (ms: bigint) => {
      wall += ms;
    },
    async act(type: string, payload: object, commandId = `act-${(acts += 1)}`) {
      const visits = type.startsWith("visitor.");
      const person = { callerKind: "person", authentication: { method: "issuer-token" } };
      const inputs = { ...request.authorityDecision.inputs, ...person, ...ada };
      await executeWorldCommand(
        {
          ...request,
          ...(type === "ResumeWorld" && { trustedWallTime: () => wall }),
          ...(visits && {
            authorization: { ...request.authorization, ...person },
            authorityDecision: {
              ...request.authorityDecision,
              inputs: { ...inputs, grants: ["runtime:world-command"] },
            },
          }),
          command: {
            ...request.command,
            commandId,
            schemaVersion: 1,
            type,
            payload: { schemaVersion: 1, ...payload },
            expected: { partitionRevision: live.head.revision },
            attribution: { ...request.command.attribution, effectiveActorId: "ada", ...ada },
          },
        } as never,
        ports,
      );
      return append;
    },
    // Supply a private hearing alongside the kernel event in this weather-only scenario.
    hearBeforeResume(...changes: object[]) {
      const hearings = changes.map((payload) => ({
        ...append.events[0]!,
        type: "visitor.hearing",
        payload,
      }));
      const open = withGames(
        request,
        {} as LockedPartitionState,
        { ...append, events: [...append.events, ...hearings] },
        policy as never,
        true,
        undefined,
        start.simulationTime,
      ).continuation!;
      continuation = { commandId: open.commandId, record: decodeWorldContinuation(open) };
    },
    async finish() {
      const { tenantId, worldId, timelineId } = request.command.target;
      const target = { tenantId, worldId, timelineId };
      const chunks: WorldCommandAppend[] = [];
      while (
        await continueWorldCommand(
          { authorization: request.authorization, target, route: request.route! },
          ports,
        )
      )
        chunks.push(append);
      return chunks;
    },
    async due(through: bigint) {
      const { tenantId, worldId, timelineId } = request.command.target;
      const target = { tenantId, worldId, timelineId };
      const { authorization } = request;
      const asked = { authorization, target, route: request.route!, through, maxCommands: 1 };
      await advanceDueWork({ ...asked, settle: true }, ports);
      return append.outcome;
    },
    games: () => live.head.games,
    clock: () => clockPolicy,
  };
}

const playing = [{ gameId: "game-1", players: [{ personaId: "ada" }] }];

it.each([true, false])("starts a game on a control of the clock (live %s)", async (live) => {
  const { act, games, clock } = world(game({ type: "ClockPolicyChanged" }), live);
  const { events } = await act("ResumeWorld", {});
  expect(events.map(({ type }) => type)).toEqual(["ClockPolicyChanged", "visitor.commons"]);
  expect(games()!.open).toMatchObject(playing);
  expect(clock().running).toBe(true);
});

it("pauses the clock again when starting it ends the game that stops the world", async () => {
  const gone = { is: "thing-state", thing: "nowhere", state: "gone" };
  const ending = { ...over, id: "end", how: "At once.", when: gone, who: "any", world: "stops" };
  const { act, games, clock } = world(
    game({ type: "ClockPolicyChanged" }, { endings: [ending] }),
    true,
  );
  await act("ResumeWorld", {});
  expect([games()!.over, clock().running]).toEqual(["game-1", false]);
});

it("counts the time a place ran slow up to the ending that stopped it", async () => {
  const gone = { is: "thing-state", thing: "nowhere", state: "gone" };
  const ending = { ...over, id: "end", how: "At once.", when: gone, who: "any", world: "stops" };
  const running = {
    ...createTimelineClockPolicy(genesis, start.simulationTime, 0n),
    running: true,
  };
  const { simulationAnchor, wallAnchor } = running;
  const slow = {
    ...running,
    pace: { speedPercent: 50, simulationAnchor, wallAnchor },
    slowed: { times: 1n, wallMs: 0n, since: 0n },
  };
  const played = world(game({ type: "weather.changed" }, { endings: [ending] }), true, start, slow);
  played.pass(4_000n);
  await played.act("world.weather.set", { schemaVersion: 2, rainIntensity: 1 });
  // The world stops at the ending's own instant, and four seconds of the wall were slow.
  expect(played.clock()).toMatchObject({
    running: false,
    simulationAnchor,
    slowed: { times: 1n, wallMs: 4_000n },
  });
});

it.each([true, false])("judges who holds a thing by the thing itself (live %s)", async (live) => {
  const held = { is: "player-holds", thing: "den-mouth" };
  const ending = { ...over, id: "end", how: "In hand.", when: held, who: "any", result: "win" };
  const ends = async (personaId: string) => {
    const heldBy = { kind: "persona", personaId };
    const entities = start.entities.map((thing) =>
      thing.objectId === "den-mouth" ? { ...thing, heldBy } : thing,
    );
    const { act, games } = world(
      game({ type: "ClockPolicyChanged" }, { endings: [ending] }),
      live,
      createWorldState({ ...start, entities } as never),
    );
    await act("ResumeWorld", {});
    return [games()!.open.length, games()!.ended.length];
  };
  expect(await ends("ada")).toEqual([0, 1]);
  expect(await ends("bo")).toEqual([1, 0]);
});

it("starts no game for a thing that is only spoken of", async () => {
  const { act, games } = world(game({ type: "VisitorSpeech", thing: "den-mouth" }), true);
  expect((await act("visitor.say", { text: "den-mouth" })).outcome).toBe("committed");
  expect(games()).toBeUndefined();
});

it("starts no game for a thing whose id the caller gave its command", async () => {
  const started = async (thing?: string) => {
    const { act, games } = world(game({ type: "weather.changed", ...(thing && { thing }) }), true);
    const rain = { schemaVersion: 2, rainIntensity: 1 };
    const { events } = await act("world.weather.set", rain, "den-mouth");
    expect(events.map(({ type }) => type)).toContain("weather.changed");
    return games();
  };
  expect(await started("den-mouth")).toBeUndefined();
  expect((await started())!.open).toMatchObject(playing);
});

it("knows a thing told of in a deed, and one whose amount changed", () => {
  const deed = { at: 0, thingId: "jar", placeId: "hall", doer: { personId: "ada" } };
  const told = { recipientId: "smith", subjectId: "deed:1", relation: "took" };
  const about = (payload: object, ids: string[]) =>
    ids.filter((id) => eventRefersTo("social.told", payload, id));
  expect(about({ ...told, deed }, ["jar", "hall", "ada", "smith", "deed:1", "took"])).toEqual([
    "jar",
    "hall",
    "ada",
    "smith",
  ]);
  expect(about({ ...told, subjectId: "jar", relation: "is-at" }, ["jar", "hall"])).toEqual(["jar"]);
  const some = { kind: "logs", quantity: 8 };
  const changes = [
    { type: "amount.divided", payload: { ...some, fromObjectId: "pile", objectId: "part" } },
    { type: "amount.joined", payload: { ...some, fromObjectId: "part", toObjectId: "heap" } },
    {
      type: "amount.made",
      payload: { used: [{ ...some, objectId: "flour" }], made: { ...some, objectId: "pie" } },
    },
  ];
  const fact = { action: "amounts", personaId: "ada", changes };
  expect(
    ["pile", "part", "heap", "flour", "pie", "logs"].filter((id) =>
      eventRefersTo("visitor.commons", { fact }, id),
    ),
  ).toEqual(["pile", "part", "heap", "flour", "pie"]);
});

it("knows whose claim lapsed on what, and which brought things an answer links", () => {
  const lapsed = { place: "plot", plotId: "patch", objectId: "beans", holders: ["ada"] };
  const about = (type: string, payload: object, ids: string[]) =>
    ids.filter((id) => eventRefersTo(type, payload, id));
  expect(
    about("claim.lapsed", { ...lapsed, tendedBy: "bo", act: "water" }, [
      "beans",
      "ada",
      "bo",
      "water",
    ]),
  ).toEqual(["beans", "ada", "bo"]);
  const marked = { objectId: "photo", personaId: "ada", spaceId: "hall" };
  expect(
    about("visitor.replied", { ...marked, answers: "letter" }, ["photo", "letter", "hall"]),
  ).toEqual(["photo", "letter"]);
  expect(about("visitor.written", { ...marked, writingId: "w" }, ["photo", "w"])).toEqual([
    "photo",
  ]);
});

const hours = (count: bigint, maxInputs = 1024) => ({
  targetTime: start.simulationTime + count * 3_600_000n,
  maxInputs,
  maxEvents: 1024,
});

it("starts a game on what an earlier chunk of an unfinished command did", async () => {
  const { act, finish, games } = world(game({ type: "routine.selected", thing: "subject" }), true);
  const first = await act("world.advance", hours(1n, 1));
  expect(first.events.map(({ type }) => type)).toEqual(["routine.selected"]);
  expect([first.continuation, games()]).toEqual([expect.anything(), undefined]);
  const later = (await finish()).flatMap(({ events }) => events.map(({ type }) => type));
  expect(later).not.toContain("routine.selected");
  expect(games()!.open).toMatchObject(playing);
});

it("lets a stopped world do its due work, and nobody else advance it", async () => {
  const games = { started: [], open: [], ended: [], tables: [], over: "game-1" };
  const stopped = world(game({ type: "none" }), true, createWorldState({ ...start, games }));
  for (const [type, payload] of [
    ["world.advance", hours(1n)],
    ["world.weather.set", { schemaVersion: 2, rainIntensity: 1 }],
  ] as const)
    expect((await stopped.act(type, payload)).stableResult).toMatchObject({
      refusal: { code: "world-over" },
    });
  expect((await stopped.act("ResumeWorld", {})).outcome).toBe("committed");
  expect(await stopped.due(hours(1n).targetTime)).toBe("committed");
  // Whoever was between two places when it stopped still gets somewhere.
  const command = { commandId: "trusted:place:1", type: "place.arrive" };
  const locked = { document: { state: { games } } };
  expect(refusedAfterTheEnd({ command } as never, locked as never)).toBeUndefined();
});

it("ends a wait where a game's time limit stops the world", async () => {
  const { targetTime } = hours(10n);
  const resting = createTimelineClockPolicy({ ...genesis, time: "play" }, start.simulationTime, 0n);
  const limit = { is: "elapsed", ms: 3_600_000 };
  const ending = { ...over, id: "late", how: "In time.", when: limit, who: "any", world: "stops" };
  const { act, due, games, clock } = world(
    game({ type: "VisitorSpeech" }, { endings: [ending] }),
    true,
    start,
    playedClockPolicy(resting, targetTime, "nap"),
  );
  // Talk starts it and takes no time.
  await act("visitor.say", { text: "Go." });
  expect(clock().simulationAnchor).toBe(targetTime);
  // The owner lives through a wait one deadline at a time.
  for (let step = 1n; clock().running && step < 10n; step += 1n) await due(hours(step).targetTime);
  const { over: stoppedBy, ended } = games()!;
  expect([stoppedBy, ended[0]!.at]).toEqual(["game-1", clock().simulationAnchor]);
  expect(clock().simulationAnchor - start.simulationTime).toBeGreaterThanOrEqual(3_600_000n);
  expect(clock().simulationAnchor).toBeLessThan(targetTime);
  // The sleeper is not roused by it: their wait is over, as time is.
  expect(clock().wait).toEqual({ commandId: "nap" });
  // They may still leave. A pack's length for that moves a stopped clock no further.
  const stopped = clock();
  expect((await act("visitor.leave", {})).outcome).toBe("committed");
  expect(clock()).toEqual(stopped);
});

it("leaves the games an act touched out of its receipt", () => {
  const event = (type: string, fact?: object) => ({ type, payload: { fact }, payloadHash: "" });
  const invited = event("visitor.commons", {
    action: "game-invite",
    ...ada,
    gameId: "game-1",
    invited: [bo],
  });
  const agreed = event("visitor.commons", { action: "game-agree", ...ada, gameId: "game-2" });
  const events = [invited, agreed, event("ClockPolicyChanged")];
  expect(withoutGames(events, "visitor.commons")).toEqual([
    {
      ...invited,
      payload: { fact: { action: "game-invite", gameId: "game-1" } },
      payloadHash: expect.stringMatching(/^sha256:/u),
    },
  ]);
  // The time an act took is its visitor's to know, where time moves with play.
  const took = { ...event("ClockPolicyChanged"), payload: { reason: "visitor.move" } };
  expect(withoutGames([took, ...events], "visitor.move")).toEqual([took]);
  expect(withoutGames(events, undefined)).toEqual([events[2]]);
});

it("settles a listener's earlier hearing when an advance finishes", async () => {
  const when = { is: "sound-stopped", sound: "hum" };
  const { act, hearBeforeResume, finish, games } = world(
    game(
      { type: "routine.selected" },
      {
        score: {
          name: "Sounds",
          points: [
            { id: "quiet", worth: 1, when },
            { id: "back", worth: 1, when: { ...when, is: "sound-returned" } },
          ],
        },
      },
    ),
    true,
  );
  await act("world.advance", hours(1n, 1));
  hearBeforeResume(
    { ...ada, kind: when.is, soundId: when.sound },
    { ...ada, kind: "sound-returned", soundId: when.sound },
  );
  expect(games()).toBeUndefined();
  await finish();
  expect(games()!.open[0]!.players).toMatchObject([
    { personaId: "ada", awarded: ["back"], score: 1 },
  ]);
});
