// test-tier: 0
// test-seconds: 2
// test-claim: Shared property, side results and departure rules survive play and journal replay.
import {
  applyGameFact,
  createWorldState,
  gameFactOf,
  ownerOf,
  sideHolding,
  visitorKey,
  withheldFrom,
} from "@clockgrove/domain";
import {
  decideCommons,
  decideGame,
  gamesView,
  serializeNamedRandomState,
  settleGames,
  visitorsOf,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { scenarioInput, scenarios } from "../../kernel/test/weather-needs.scenario.js";
import {
  behaviorPackOf,
  createSimulatorPackPorts,
  seedGenesis,
} from "../../simulator/src/index.js";
import { sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { swing } from "../../simulator/test/fixtures/skill-test.js";
import { lighthouseSource } from "../../simulator/test/fixtures/winnability.js";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "../../world-pack-sdk/src/index.js";
import {
  decodePartitionState,
  encodePartitionCognition,
  executeWorldCommand,
  LivePartition,
  replayVisitorEvent,
  type WorldCommandAppend,
  type WorldCommandStep,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const { randomState } = await scenarioInput(scenarios.weather);

const gameId = "game-1";
const join = { kind: "game-join", gameId };
const leave = { kind: "game-give-up", gameId };
const invite = (personaId: string, sideId: string) => ({
  kind: "game-invite",
  gameId,
  personaId,
  sideId,
});
const strike = { use: swing.use, targetId: swing.targetId, toolId: swing.toolId };
async function play(
  kind = "invite",
  mode: "full" | "solo" | "waiting" | "timed" | "alternating" = "full",
) {
  const solo = mode === "solo";
  const declared = {
    id: "climb",
    ...(mode === "alternating" && { turns: "alternating" }),
    ...(mode === "timed" && { abandonAfterMs: 1 }),
    name: "Climb",
    about: "Reach the gallery.",
    players: solo ? { min: 1, max: 1 } : { min: 3, max: 3 },
    start: { on: "players" },
    sides: [
      {
        id: "north",
        name: "North",
        capacity: solo ? 1 : 2,
        holds: { things: ["beacon.desk"], people: ["beacon.master"], places: ["beacon.hall"] },
        onAbandon: { kind, ...(kind === "dissolve" && { property: "release" }) },
      },
      { id: "south", name: "South", capacity: 1, holds: {}, onAbandon: { kind: "hold" } },
    ].slice(0, solo ? 1 : 2),
    endings: [
      {
        id: "top",
        name: "Top",
        how: "Go north.",
        says: "At the gallery.",
        when: { is: "player-in", space: "beacon.gallery" },
        result: "win",
        others: "loss",
      },
    ],
  };
  const games: object[] = [declared];
  if (mode === "alternating") {
    const { sides, ...other } = declared;
    games.push({ ...other, id: "other", players: { min: 2, max: 2 } });
  }
  const source = await lighthouseSource((policy) => ({ ...policy, games }));
  const ports = { sha256: sha256Hex };
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  const validated = await validateWorldPack(source, createSimulatorPackPorts(ports));
  if (!seeded.ok || !validated.ok) throw new Error("the lighthouse is no world");
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const { bundle } = seeded.value;
  const behavior = behaviorPackOf(validated.value, bundle.artifact)!;

  let live = new LivePartition({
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
    const isLive = !bodies.some((body) => body.standing);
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
        mayStop: async () => false,
        visitors: { contentHash: behavior.contentHash, spaceDefinitions: [], policy },
        journal: {
          executeWorldCommand: async (_: unknown, run: WorldCommandStep) => {
            append = run({
              ...{ document: live.document, schedules: [], coveredHeadSequence: 0n },
              ...(isLive && { live }),
              ...{ revision: head.revision, packContentHash: behavior.contentHash },
              visitorAnchor: bodies.find(({ personaId }) => personaId === name)?.spaceId ?? null,
              visitorListeners: bodies,
              visitorRoles: Object.fromEntries(bodies.map((body) => [visitorKey(body), []])),
              holdings: { possessions: [], presentPersonas: [] },
            } as never);
            if (isLive) live.settle(append.outcome === "committed");
            else if (append.state)
              live = new LivePartition(
                decodePartitionState(append.state, encodePartitionCognition(state)),
              );
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    journal.push(...append.events);
    return append;
  };
  const commons = (action: object, name?: string) => send("visitor.commons", { action }, name);
  for (const name of ["ada", "bo", "cam", "dee"])
    expect((await send("visitor.join", {}, name)).outcome).toBe("committed");
  expect((await commons({ kind: "game-start", game: "climb" })).outcome).toBe("committed");
  if (!solo && mode !== "waiting")
    for (const [name, side] of [
      ["bo", "north"],
      ["cam", "south"],
    ] as const) {
      expect((await commons(invite(name, side))).outcome).toBe("committed");
      expect((await commons(join, name)).outcome).toBe("committed");
    }
  const view = () =>
    gamesView(
      policy.games,
      live.head.games,
      { principalId: "cam-player", worldMembershipId: "cam-member", personaId: "cam" },
      (id) => id,
    );
  const replay = () =>
    expect(journal.reduce(replayVisitorEvent, createWorldState(bundle.state))).toEqual(
      live.document.state,
    );
  return { send, commons, live, replay, view, policy };
}
const refusal = ({ stableResult }: WorldCommandAppend) =>
  (stableResult as { refusal?: { code: string } }).refusal?.code;

it("shares side holdings and awards the qualifying player's whole side", async () => {
  const { send, live, replay, policy } = await play();
  const state = live.document.state;
  const title = { kind: "side", gameId, sideId: "north" };
  expect(sideHolding(state.games, "place", "beacon.hall")).toEqual(title);
  expect(ownerOf(state, undefined, "beacon.master")?.owner).toEqual(title);
  for (const personaId of ["ada", "bo", "cam"]) {
    const denied = withheldFrom(state, undefined, "beacon.master", {
      kind: "persona",
      personaId,
    } as never);
    expect(denied?.owner).toEqual(personaId === "cam" ? title : undefined);
  }
  const build = (personaId: string, keep = false) =>
    decideCommons(
      {
        ...policy,
        commons: {
          claimable: ["beacon.hall"],
          builderRoles: ["builder"],
          residentRoles: ["resident"],
          lots: ["lot"],
          materials: [],
          recipes: [],
          settings: [],
          quorum: 2,
          claims: { standing: "clears", lapse: { afterMs: 5000, warnMs: 1000, tending: ["keep"] } },
        },
      },
      keep
        ? {
            owners: [{ spaceId: "beacon.hall", personaIds: ["cam"] }],
            rooms: [],
            consumed: [],
            objects: [],
            settings: [],
            proposals: [],
            made: 0,
            proposed: 0,
          }
        : undefined,
      { personaId, roles: ["builder"], spaceId: "beacon.hall", games: state.games! },
      keep
        ? { kind: "keep" }
        : { kind: "build", name: "Home", description: "A house.", exit: "in", returnExit: "out" },
    );
  expect(build("cam", true)).toMatchObject({
    ok: true,
    fact: { action: "keep", term: { afterMs: 5000 } },
  });
  expect(build("bo", true)).toMatchObject({ ok: false, code: "not-owner" });
  expect(build("cam")).toMatchObject({ ok: false, code: "not-owner" });
  expect(build("bo")).toMatchObject({
    ok: true,
    fact: { action: "build", fromSpaceId: "beacon.hall" },
  });
  expect(
    withheldFrom(state, undefined, "beacon.desk", { kind: "persona", personaId: "ada" } as never, {
      principalId: "other",
      worldMembershipId: "other",
      personaId: "ada",
    })?.owner,
  ).toEqual(title);
  expect(refusal(await send("visitor.use", strike, "cam"))).toBe("not-yours");
  expect((await send("visitor.use", strike, "bo")).outcome).toBe("committed");
  expect((await send("visitor.move", { exit: "north" })).outcome).toBe("committed");
  expect(
    live.head.games?.ended[0]?.players.map(({ personaId, sideId, result }) => [
      personaId,
      sideId,
      result,
    ]),
  ).toEqual([
    ["ada", "north", "win"],
    ["bo", "north", "win"],
    ["cam", "south", "loss"],
  ]);
  replay();
});

it("advances only held turns across opposite seating orders", async () => {
  const { send, commons, live, replay } = await play("invite", "alternating");
  const gameId = "game-2";
  expect((await commons({ kind: "game-start", game: "other" }, "bo")).outcome).toBe("committed");
  expect((await commons({ kind: "game-invite", gameId, personaId: "ada" }, "bo")).outcome).toBe(
    "committed",
  );
  expect((await commons({ kind: "game-join", gameId }, "ada")).outcome).toBe("committed");
  const turns = () => live.head.games?.open.map((game) => game.lastPlayer);
  expect((await send("visitor.use", strike, "ada")).outcome).toBe("committed");
  expect(turns()).toEqual([0, undefined]);
  expect(refusal(await send("visitor.use", strike, "ada"))).toBe("out-of-turn");
  expect((await send("visitor.use", strike, "bo")).outcome).toBe("committed");
  expect(turns()).toEqual([1, 0]);
  replay();
});

it("spends the follower's turn when an outsider leads them to the gallery", async () => {
  const { send, replay } = await play("invite", "alternating");
  const instruction = { kind: "follow", personaId: "dee" };
  expect((await send("visitor.stand", { instruction })).outcome).toBe("committed");
  const move = await send("visitor.move", { exit: "north" }, "dee");
  expect(move.events).toContainEqual(
    expect.objectContaining({
      type: "VisitorTransition",
      attribution: expect.objectContaining({ personaId: "ada" }),
      payload: expect.objectContaining({ kind: "moved", spaceId: "beacon.gallery" }),
    }),
  );
  expect(move.events).toContainEqual(
    expect.objectContaining({
      payload: expect.objectContaining({
        fact: expect.objectContaining({ action: "game-turn", gameId, personaId: "ada" }),
      }),
    }),
  );
  replay();
});

it("keeps the next player's turn when the previous player leaves a side", async () => {
  const { send, commons, view, replay } = await play("invite", "alternating");
  expect(refusal(await send("visitor.use", strike, "bo"))).toBe("out-of-turn");
  expect((await send("visitor.use", strike, "ada")).outcome).toBe("committed");
  expect(view().playing[0]?.turn?.id).toBe("bo");
  expect((await commons(leave, "ada")).outcome).toBe("committed");
  expect(view().playing[0]?.turn?.id).toBe("bo");
  replay();
});

it("tells the remaining players and admits an invited successor to the vacant side", async () => {
  const { send, commons, view, replay } = await play();
  expect(refusal(await commons(invite("dee", "north")))).toBe("game-full");
  await commons(leave);
  expect(view().playing[0]?.sides?.[0]?.departure).toEqual({ player: "ada", effect: "remaining" });
  await commons(leave, "bo");
  expect(view().playing[0]?.sides?.[0]?.departure).toEqual({ player: "bo", effect: "invite" });
  expect(refusal(await send("visitor.use", strike, "bo"))).toBe("not-yours");
  expect(refusal(await commons(join, "dee"))).toBe("not-invited");
  expect((await commons(invite("dee", "north"), "cam")).outcome).toBe("committed");
  expect((await commons(join, "dee")).outcome).toBe("committed");
  expect((await send("visitor.use", strike, "dee")).outcome).toBe("committed");
  replay();
});

it("holds a side closed or releases its property on dissolution", async () => {
  for (const kind of ["hold", "dissolve"]) {
    const { commons, send, live, replay, view } = await play(kind);
    await commons(leave);
    await commons(leave, "bo");
    expect(view().playing[0]?.sides?.[0]?.departure).toEqual({ player: "bo", effect: kind });
    expect(refusal(await commons(invite("dee", "north"), "cam"))).toBe("game-full");
    expect(sideHolding(live.head.games, "place", "beacon.hall")?.sideId).toBe(
      kind === "hold" ? "north" : undefined,
    );
    expect((await send("visitor.use", strike, "cam")).outcome).toBe(
      kind === "hold" ? "rejected" : "committed",
    );
    replay();
  }
});

it("lets the last player arrange succession without lending a full seat", async () => {
  const { commons, send, replay } = await play("invite", "solo");
  expect((await commons(invite("dee", "north"))).outcome).toBe("committed");
  expect(refusal(await commons(join, "dee"))).toBe("game-full");
  expect((await commons(leave)).outcome).toBe("committed");
  expect((await commons(join, "dee")).outcome).toBe("committed");
  expect((await send("visitor.use", strike, "dee")).outcome).toBe("committed");
  replay();
});

it("releases an empty game even if a side never filled", async () => {
  for (const kind of ["invite", "hold", "dissolve"]) {
    const { commons, live, replay } = await play(kind, "waiting");
    await commons(leave);
    expect(live.head.games?.open).toEqual([]);
    expect(live.head.games?.ended[0]?.ending).toBe("abandoned");
    expect(sideHolding(live.head.games, "place", "beacon.hall")).toBeUndefined();
    expect((await commons({ kind: "game-start", game: "climb" }, "bo")).outcome).toBe("committed");
    replay();
  }
});

it("renews the acting player and opens an inactive player's side for replacement", async () => {
  const { policy, live, view } = await play("invite", "timed");
  expect(view().playing[0]?.players[0]).not.toHaveProperty("activeAt");
  const before = live.head.games!;
  const cam = before.open[0]!.players[2]!;
  const time = live.head.simulationTime + 1n;
  const visitors = [
    ...before.open[0]!.players.map((player) => ({ ...player, spaceId: "beacon.hall" })),
    {
      personaId: "dee",
      worldMembershipId: "dee-member",
      principalId: "dee-player",
      spaceId: "beacon.hall",
    },
  ];
  const { games, facts } = settleGames(
    policy.games!,
    before,
    { time, visitors, thing: () => undefined, holds: () => false },
    { from: time - 1n, actor: cam, happened: () => undefined, mayStop: false },
    () => undefined,
  );
  expect(games?.open[0]?.players.map((player) => player.personaId)).toEqual(["cam"]);
  expect(games?.open[0]?.sides?.[0]?.departure).toEqual({ personaId: "bo", effect: "invite" });
  expect(
    decideGame(
      policy.games,
      games,
      { ...cam, visitors, roles: [] },
      { kind: "game-invite", gameId, personaId: "dee", sideId: "north" },
    ),
  ).toMatchObject({ ok: true });
  expect(
    facts.reduce((state, fact) => applyGameFact(state, gameFactOf(fact)!, time), before),
  ).toEqual(games);
});
