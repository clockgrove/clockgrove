// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: A pack's game of invited players takes a client's claim of a test of skill within the
//  results it declares, records it as that client's, and plays an old playtest's recorded inputs.
import { createWorldState, type OwnershipPolicy } from "@clockgrove/domain";
import { serializeNamedRandomState, visitorsOf } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { scenarioInput, scenarios } from "../../kernel/test/weather-needs.scenario.js";
import {
  behaviorPackOf,
  createSimulatorPackPorts,
  seedGenesis,
} from "../../simulator/src/index.js";
import { sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { RECORDED_TRIES, swingTest } from "../../simulator/test/fixtures/skill-test.js";
import { lighthouseSource } from "../../simulator/test/fixtures/winnability.js";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "../../world-pack-sdk/src/index.js";
import {
  executeWorldCommand,
  LivePartition,
  replayVisitorEvent,
  type TimelineClockPolicy,
  type WorldCommandAppend,
  type WorldCommandStep,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const { randomState } = await scenarioInput(scenarios.weather);
const MINUTE = 60_000n;
const tried = (result: string) => ({ is: "tried", test: "swing", result });
const ending = {
  ...{ id: "top", name: "Top", how: "Climb.", says: "Someone stands at the top.", result: "win" },
  when: { is: "player-in", space: "beacon.tower" },
};
/** The playtest's game as a living world declares it: its test is the old engine's, unedited. */
const game = (more: object = {}) => ({
  ...{ id: "climb", name: "Climb", about: "Up the light.", players: { min: 1, max: 2 } },
  start: { on: "players" },
  score: {
    name: "Score",
    points: [
      { id: "charts", worth: 1, when: { is: "player-in", space: "beacon.gallery" } },
      { id: "struck", worth: 1, when: { is: "any", of: [tried("good"), tried("fair")] } },
      { id: "true", worth: 2, when: tried("good") },
    ],
  },
  tests: [swingTest],
  endings: [ending],
  ...more,
});

/** The lighthouse with `declared`, played on its owner's live world. */
async function lighthouse(
  declared: object,
  mayStop = false,
  ownership?: OwnershipPolicy,
  clockPolicy?: TimelineClockPolicy,
) {
  const source = await lighthouseSource((policy) => ({ ...policy, games: [declared].flat() }));
  const ports = { sha256: sha256Hex };
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  const validated = await validateWorldPack(source, createSimulatorPackPorts(ports));
  if (!seeded.ok || !validated.ok) throw new Error("the lighthouse is no world");
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const { bundle } = seeded.value;
  const pack = behaviorPackOf(validated.value, bundle.artifact)!;
  const behavior = { ...pack, policy: { ...pack.policy, ...(ownership && { ownership }) } };
  const live = new LivePartition({
    state: bundle.state,
    schedules: bundle.schedules,
    randomState: serializeNamedRandomState(randomState),
  } as never);
  const journal: WorldCommandAppend["events"][number][] = [];
  const send = async (type: string, payload: object = {}, name = "ada") => {
    const { head } = live;
    const { tenantId, worldId, timelineId, partitionId } = head;
    const principalId = name === "ada" ? FIXTURE_SCOPE.principalId : `${name}-player`;
    const scope = {
      ...{ ...FIXTURE_SCOPE, tenantId, worldId, timelineId, partitionId },
      principalId: principalId as typeof FIXTURE_SCOPE.principalId,
    };
    const request = fixtureRequest(scope, `act-${journal.length}-${type}-${name}`, []);
    const person = { callerKind: "person", authentication: { method: "issuer-token" } };
    const who = {
      ...{ principalId: scope.principalId, worldMembershipId: `${name}-member`, personaId: name },
    };
    const state = live.document.state;
    const bodies = visitorsOf(state).all();
    const possessions = state.entities.flatMap(({ objectId, heldBy }) =>
      heldBy ? [{ objectId, holder: heldBy }] : [],
    );

    let append!: WorldCommandAppend;
    await executeWorldCommand(
      {
        ...request,
        authorization: { ...request.authorization, ...person },
        authorityDecision: {
          ...request.authorityDecision,
          inputs: {
            ...{ ...request.authorityDecision.inputs, ...person, ...who },
            grants: ["runtime:world-command"],
          },
        },
        command: {
          ...{ ...request.command, schemaVersion: 1, type },
          payload: { schemaVersion: 1, ...payload },
          expected: { partitionRevision: head.revision },
          attribution: { ...request.command.attribution, effectiveActorId: name, ...who },
        },
      } as never,
      {
        behavior: { behaviorFor: async () => behavior, visitorPolicyFor: async () => policy },
        mayStop: async () => mayStop,
        visitors: {
          contentHash: behavior.contentHash,
          spaceDefinitions: policy.spaces.map(({ id }) => ({ id, parent: null, version: 1 })),
          policy,
        },
        journal: {
          executeWorldCommand: async (_: unknown, run: WorldCommandStep) => {
            append = run({
              ...{ document: live.document, live, schedules: [], coveredHeadSequence: 0n },
              ...{ revision: head.revision, packContentHash: behavior.contentHash },
              visitorAnchor: bodies.find(({ personaId }) => personaId === name)?.spaceId ?? null,
              visitorListeners: bodies,
              holdings: { possessions, presentPersonas: [] },
              ...(clockPolicy && { clockPolicy }),
            } as never);
            live.settle(append.outcome === "committed");
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    journal.push(...append.events);
    return append;
  };
  const player = (name = "ada") =>
    live.head.games!.open[0]!.players.find(({ personaId }) => personaId === name)!;
  const born = bundle.state;
  const commons = (action: object, name?: string) => send("visitor.commons", { action }, name);
  return { send, commons, player, journal, live, born };
}

/** A recorded action as the living path's own command, with nothing of it changed. */
function commandOf(recorded: { readonly kind: string }): [string, object] {
  const { kind, ...fields } = recorded as { kind: string; action: { kind: string } };
  if (kind !== "try") return [`visitor.${kind}`, fields];
  const [type, action] = commandOf(fields.action);
  return ["visitor.try", { ...fields, gameId: "game-1", type, action }];
}
const refusal = ({ stableResult }: WorldCommandAppend) =>
  (stableResult as { refusal?: { code: string } }).refusal?.code;
const skill = ({ stableResult }: WorldCommandAppend) => (stableResult as { skill?: object }).skill;

it("declares the tests a game of invited players takes, and no other game takes any", async () => {
  await expect(lighthouse(game({ start: { on: "world" } }))).rejects.toThrow(/players start/u);
  const unfair = { ...swingTest, fair: { happens: false, words: "Missed." } };
  await expect(lighthouse(game({ tests: [unfair] }))).rejects.toThrow(/fair try must/u);
  for (const when of [tried("good"), { is: "score", atLeast: 2 }])
    await expect(lighthouse(game({ endings: [{ ...ending, when }] }))).rejects.toThrow();
  // Nor behind a double denial, which only a claim makes true.
  const when = { is: "not", of: { is: "not", of: tried("good") } };
  const hidden = { name: "Score", points: [{ id: "true", worth: 2, when }] };
  const waits = [{ ...ending, when: { is: "score", atLeast: 1 } }];
  await expect(lighthouse(game({ score: hidden, endings: waits }))).rejects.toThrow(/atLeast/u);
  // Nor behind a point that waits for a score only a claim begins; one a plain act begins is fine.
  const chained = (first: object) => ({
    name: "Score",
    points: [
      { id: "next", worth: 1, when: { is: "score", atLeast: 1 } },
      { id: "first", worth: 1, when: first },
    ],
  });
  const claimedOnly = game({ score: chained(tried("good")), endings: waits });
  await expect(lighthouse(claimedOnly)).rejects.toThrow(/atLeast/u);
  const both = [{ ...ending, when: { is: "score", atLeast: 2 } }];
  await lighthouse(game({ score: chained(ending.when), endings: both }));

  const { score: _score, tests: _tests, ...plain } = game();
  const untested = await lighthouse(plain);
  const swung = commandOf(RECORDED_TRIES[1]);
  await untested.send("visitor.join");
  expect(refusal(await untested.send(...swung))).toBe("unknown-game");
  await untested.commons({ kind: "game-start", game: "climb" });
  expect(refusal(await untested.send(...swung))).toBe("no-skill-test");

  const { send, commons, player } = await lighthouse(game());
  await send("visitor.join");
  await send("visitor.join", {}, "bo");
  await commons({ kind: "game-start", game: "climb" });
  expect(refusal(await send(...swung, "bo"))).toBe("not-playing");
  await commons({ kind: "game-invite", gameId: "game-1", personaId: "bo" });
  await commons({ kind: "game-join", gameId: "game-1" }, "bo");
  expect((await send(...swung, "bo")).outcome).toBe("committed");
  expect([player("ada").score, player("bo").score]).toEqual([0, 3]);
});

it("plays the recorded inputs of the old engine's playtest, and records each claim as its client's", async () => {
  const { send, commons, player, journal, live, born } = await lighthouse(game());
  await send("visitor.join");
  await commons({ kind: "game-start", game: "climb" });
  const played: unknown[] = [];
  for (const recorded of RECORDED_TRIES) {
    const from = journal.length;
    const append = await send(...commandOf(recorded));
    const types = journal.slice(from).map(({ type }) => type);
    played.push([refusal(append) ?? skill(append) ?? "done", player().score, types]);
  }
  const said = (result: "good" | "poor") => ({ test: "swing", result, ...swingTest[result] });
  const [commonsEvent, use] = ["visitor.commons", "visitor.use"];
  expect(played).toEqual([
    // A poor try changes nothing: the claim is all that is recorded.
    [said("poor"), 0, [commonsEvent]],
    [said("good"), 3, [use, commonsEvent, commonsEvent, commonsEvent]],
    [said("good"), 3, [use, commonsEvent]],
    ["unknown-skill-result", 3, []],
    ["done", 4, ["VisitorTransition", commonsEvent]],
    // No claim reaches the desk from the gallery.
    ["tool-unreachable", 4, []],
  ]);
  const claims = journal.filter(
    ({ payload }) => (payload as { fact?: { action: string } }).fact?.action === "game-try",
  );
  const ada = { principalId: "principal-1", worldMembershipId: "ada-member", personaId: "ada" };
  expect(claims.map(({ payload }) => (payload as { fact: object }).fact)).toEqual(
    (["poor", "good", "good"] as const).map((result) => ({
      ...{ action: "game-try", gameId: "game-1", ...ada, test: "swing", result },
      ...{ happens: result === "good", source: "client" },
    })),
  );
  expect(claims[0]!.attribution).toMatchObject(ada);
  // The journal alone gives the same world.
  const replayed = journal.reduce(replayVisitorEvent, createWorldState(born));
  expect(replayed).toEqual(live.document.state);
});

it("covers no harm to another's thing without their yes, however the test is said to go", async () => {
  const owner = { kind: "character", objectId: "beacon.master" } as never;
  const { send, commons, journal } = await lighthouse(game(), false, {
    schemaVersion: 1,
    belongings: [{ objectId: "beacon.desk", owner }],
  });
  await send("visitor.join");
  await send("visitor.join", {}, "bo");
  await commons({ kind: "game-start", game: "climb" });
  const before = journal.length;
  for (const recorded of RECORDED_TRIES.slice(0, 2))
    expect(refusal(await send(...commandOf(recorded)))).toBe("not-yours");
  expect(journal).toHaveLength(before);
});

it("settles a claim the same whether or not another game's ending stops the world", async () => {
  const reached = { ...ending, when: { is: "player-in", space: "beacon.gallery" } };
  const tests = [{ ...swingTest, act: { kind: "moved", spaceId: "beacon.gallery" } }];
  const { score: _score, tests: _tests, ...plain } = game({ id: "peak", start: { on: "world" } });
  const peak = { ...plain, endings: [{ ...reached, world: "stops" }] };
  for (const mayStop of [false, true]) {
    const { send, commons, live } = await lighthouse(
      [peak, game({ tests, endings: [reached] })],
      mayStop,
    );
    await send("visitor.join");
    await commons({ kind: "game-start", game: "climb" });
    const act = { type: "visitor.move", action: { exit: "north" } };
    await send("visitor.try", { gameId: "game-2", result: "good", ...act });
    const { ended, open, over } = live.head.games!;
    expect(ended).toMatchObject([
      { game: "climb", players: [{ score: 4, result: "win" }] },
      { game: "peak" },
    ]);
    expect([open, over]).toEqual([[], mayStop ? "game-1" : undefined]);
  }
});

it("takes as long as the act it covers where time moves with play, also when the try fails", async () => {
  const listening = { id: "ear", act: { kind: "sensed", sense: "listen" }, does: "Listen." };
  const { score: _score, ...plain } = game({ tests: [swingTest, { ...swingTest, ...listening }] });
  const { send, commons, live } = await lighthouse(plain, false, undefined, {
    ...{ schemaVersion: 1, version: 1n, running: true, simulationAnchor: 0n, wallAnchor: 0n },
    ...{ simulationMillisecondsPerWallMillisecond: 1, catchUpCapMs: 60_000n, time: "play" },
  });
  const took = ({ clockPolicy }: WorldCommandAppend) =>
    clockPolicy && clockPolicy.simulationAnchor - live.head.simulationTime;
  await send("visitor.join");
  await commons({ kind: "game-start", game: "climb" });
  const swung = await send(...commandOf(RECORDED_TRIES[1]));
  const missed = await send(...commandOf(RECORDED_TRIES[0]));
  const act = { type: "visitor.sense", action: { action: { kind: "listen" } } };
  const heard = await send("visitor.try", { gameId: "game-1", result: "good", ...act });
  const code = await send("visitor.try", { gameId: "game-9", result: "good", ...act });
  expect(missed.events.map(({ type }) => type)).toContain("ClockPolicyChanged");
  expect([swung, missed].map(took)).toEqual([MINUTE, MINUTE]);
  // To listen is a gesture that takes no time, and a claim adds none.
  expect([skill(heard), took(heard)]).toMatchObject([{ test: "ear", happens: true }, undefined]);
  expect([refusal(code), took(code)]).toEqual(["unknown-game", undefined]);
});

const swingAct = {
  gameId: "game-1",
  type: "visitor.use",
  action: { toolId: "beacon.hammer", targetId: "beacon.desk", use: "strike" },
};

it("projects skill outcomes without acting, within the author's disclosure", async () => {
  for (const hide of [false, true]) {
    const tests = [{ ...swingTest, ...(hide && { preview: "words" }) }];
    const { send, commons, live, journal } = await lighthouse(game({ tests }));
    await send("visitor.join");
    await commons({ kind: "game-start", game: "climb" });
    const before = live.document;
    const count = journal.length;
    const preview = await send("visitor.try", { ...swingAct, result: "preview" });
    const projected = (result: "good" | "fair" | "poor", score: number) => ({
      ...swingTest[result],
      ...(!hide && { score, ending: null }),
    });
    expect(preview.stableResult).toEqual({
      status: "preview",
      stakes: {
        test: "swing",
        does: swingTest.does,
        results: {
          good: projected("good", 3),
          fair: projected("fair", 1),
          poor: projected("poor", 0),
        },
      },
    });
    expect(live.document).toEqual(before);
    expect(journal).toHaveLength(count);
  }
});

it("protects skill targets held by another player before preview and every claim", async () => {
  const action = { kind: "pickup", objectId: "beacon.hammer" };
  const attempt = { gameId: "game-1", type: "visitor.mobility", action: { action } };
  const { send, commons, journal, live } = await lighthouse(
    game({ tests: [{ ...swingTest, act: action }] }),
  );
  await send("visitor.join");
  await send("visitor.join", {}, "bo");
  expect((await send(attempt.type, attempt.action, "bo")).stableResult).toMatchObject({
    status: "committed",
  });
  await commons({ kind: "game-start", game: "climb" });
  const count = journal.length;
  expect(refusal(await send(attempt.type, attempt.action))).toBe("skill-not-yours");
  for (const result of ["preview", "good", "fair", "poor"])
    expect((await send("visitor.try", { ...attempt, result })).stableResult).toMatchObject({
      status: "refused",
      refusal: {
        code: "skill-not-yours",
        reason: "A test of skill cannot take or change what another player holds.",
      },
    });
  expect(live.document.state.entities.find((e) => e.objectId === action.objectId)?.heldBy).toEqual({
    kind: "persona",
    personaId: "bo",
  });
  expect(journal).toHaveLength(count);
});

it("defaults skill acts to fair with earned points and truthful attribution", async () => {
  const { send, commons, player, journal } = await lighthouse(game());
  await send("visitor.join");
  await commons({ kind: "game-start", game: "climb" });
  const plain = await send(swingAct.type, swingAct.action);
  expect(skill(plain)).toEqual({
    test: "swing",
    result: "fair",
    source: "fair-default",
    ...swingTest.fair,
  });
  expect(player().score).toBe(1);
  expect(journal.map((e) => e.payload)).toContainEqual(
    expect.objectContaining({
      fact: expect.objectContaining({ action: "game-try", result: "fair", source: "fair-default" }),
    }),
  );
});
