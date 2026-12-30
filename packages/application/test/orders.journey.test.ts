// test-tier: 0
// test-seconds: 0.5
// test-claim: A character sent with an order goes there room by room on the world's clock, tries the
//   task by how things are there, and comes back or sends a runner or a letter, and the player learns
//   only what reaches them: all of it, a runner's part of it, late, or nothing; one who carries an
//   order or its word can be met, questioned and kept back, and ends a talk to go on; an order that
//   never got there was never tried; and every step is the same on a live world, on a replay and on
//   the whole state

import { decodeCanonicalNode, type PrincipalId, type WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState, reduceWorldEvent, type WorldEvent } from "@clockgrove/domain";
import {
  burningSpaces,
  createDeterministicIdSource,
  createWorldSchedules,
  emptyVisitorSenses,
  initializeNamedRandomStreams,
  knownOrders,
  serializeNamedRandomState,
  visitorDark,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  decodeStoredPartitionDocument,
  executeWorldCommand,
  LivePartition,
  type WorldCommandAppend,
} from "../src/index.js";
import { fuelChanges } from "../src/visitor/lights.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const MINUTE = 60_000n;
const label = (id: string, more: object = {}) => ({ id, name: id, description: id, ...more });
const rules = Object.fromEntries(
  ["pickup", "drop", "give", "moveWithinSpace", "crossSpace"].map((act) => [act, "allow"]),
);
const ROOMS = ["hall", "road", "mill", "cellar", "vault"];
const policy = {
  carrying: true,
  entrySpaceId: "hall",
  spaces: [
    label("hall", { exits: [{ name: "out", to: "road" }] }),
    label("road", {
      exits: [
        { name: "in", to: "hall" },
        { name: "east", to: "mill", way: { minutes: 60 } },
      ],
    }),
    label("mill", {
      exits: [
        { name: "west", to: "road", way: { minutes: 60 } },
        { name: "down", to: "cellar" },
        { name: "gate", to: "vault" },
      ],
    }),
    label("cellar", { dark: true, exits: [{ name: "up", to: "mill" }] }),
    label("vault", { denyEntry: "It is shut.", exits: [{ name: "gate", to: "mill" }] }),
  ],
  entities: [
    label("keeper", { manner: { heeds: ["go", "take"], wants: ["axe", "anvil", "millstone"] } }),
    label("cook", { manner: { heeds: ["go"] } }),
    label("boy", { manner: { heeds: ["go"] } }),
    ...["miller", "lamp", "axe", "anvil", "millstone", "coin"].map((id) => label(id)),
  ],
  mobility: {
    bindings: [
      { policyId: "carry", policyVersion: "1", scopeType: "world", scopeId: "world", rules },
    ],
    archetypes: ["lamp", "axe", "anvil", "coin"].map((id) => ({
      id: `${id}-kind`,
      mobility: "world",
    })),
    acceptsGifts: [],
  },
};
const facts = [{ subject: "anvil", fact: "mass", value: 900_000 }];
const spaceDefinitions = ROOMS.map((id) => ({
  id,
  version: 1,
  parent: null,
  frame: { frameId: `${id}-floor` },
}));
const thing = (objectId: string, spaceId: string, more: object = {}) => ({
  objectId,
  spaceId,
  archetypeId: `${objectId}-kind@1`,
  pose: { frameId: `${spaceId}-floor`, frameVersion: 1, coordinates: [0n, 0n] },
  containment: { kind: "object", capacity: 1 },
  ...more,
});
const someone = { conversationMode: "cognitive" };
const world = createWorldState({
  schemaVersion: 1,
  tenantId: FIXTURE_SCOPE.tenantId,
  worldId: FIXTURE_SCOPE.worldId,
  timelineId: FIXTURE_SCOPE.timelineId,
  partitionId: FIXTURE_SCOPE.partitionId,
  revision: 7n,
  simulationTime: 0n,
  weather: { rainIntensity: 0 },
  spatialFrames: spaceDefinitions.map(({ frame: { frameId } }) => ({
    frameId,
    version: 1,
    dimensions: 2,
    unit: { name: "millimetre", fractionalDigits: 0 },
    axes: {
      axes: [
        { name: "x", positiveDirection: "east" },
        { name: "y", positiveDirection: "north" },
      ],
    },
    origin: [0n, 0n],
    gravity: { kind: "constant-vector", vector: [0n, -9800n] },
  })),
  entities: [
    thing("anvil", "mill"),
    thing("axe", "mill"),
    thing("boy", "mill", someone),
    thing("coin", "cellar"),
    thing("cook", "hall", someone),
    thing("keeper", "hall", someone),
    thing("lamp", "hall"),
    thing("miller", "mill", someone),
    thing("millstone", "mill"),
  ],
} as never);
const RANDOM = serializeNamedRandomState(
  initializeNamedRandomStreams({ version: 1, seed: "hall" }, []),
);
const behavior = {
  schemaVersion: 1,
  version: "1",
  decisionIntervalMs: 1000n,
  hungerPerInterval: 0,
  wetnessPerInterval: 0,
  dryingPerInterval: 0,
  hungerWeight: 0,
  shelterWeight: 0,
};
const pack = {
  schemaVersion: 1,
  packId: "pack",
  packVersion: "1.0.0",
  contentHash: "a".repeat(64),
  archetypes: world.entities.map(({ archetypeId }) => archetypeId),
  policy: behavior,
};

type Payload = Readonly<Record<string, unknown>>;

/** A world played through its own commands, by visitors who stand where `at` says. */
class Play {
  state = world;
  at: Record<string, string> = { ada: "hall", ben: "road" };
  holds: Record<string, string> = {};
  burning: string[] = [];
  found: { personaId: string; objectId: string }[] = [];
  pack: object = policy;
  facts: object[] = facts;
  #commands = 0;
  readonly steps: { readonly type: string; readonly payload: Payload; readonly time: bigint }[] =
    [];
  /** Each exchange that was broken off, as whose it was, why and the minute. */
  readonly brokenOff: string[] = [];

  async command(type: string, payload: object, who = "ada") {
    const { state } = this;
    const visitor = { personaId: who as WorldPersonaId, principalId: `p-${who}` as PrincipalId };
    const request = fixtureRequest(
      { ...FIXTURE_SCOPE, ...visitor, spaceId: "hall" } as never,
      type,
      [],
    );
    const identity = { ...visitor, worldMembershipId: `m-${who}` };
    const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
    const commandId = `command-${String(++this.#commands).padStart(3, "0")}`;
    let append!: WorldCommandAppend;
    const { authorization, authorityDecision, command } = request;
    await executeWorldCommand(
      {
        ...request,
        authorization: { ...authorization, ...caller },
        authorityDecision: {
          ...authorityDecision,
          inputs: {
            ...authorityDecision.inputs,
            ...caller,
            ...identity,
            grants: ["runtime:world-command"],
          },
        },
        command: {
          ...command,
          commandId,
          schemaVersion: 1,
          type,
          expected: { partitionRevision: state.revision },
          attribution: { ...command.attribution, ...identity, effectiveActorId: who },
          payload: { schemaVersion: 1, ...payload },
        },
      } as never,
      {
        visitors: {
          policy: this.pack as never,
          contentHash: pack.contentHash,
          spaceDefinitions,
          facts: this.facts as never,
        },
        behavior: { behaviorFor: async () => pack as never },
        journal: {
          executeWorldCommand: async (_: unknown, step: (locked: never) => WorldCommandAppend) => {
            const ids = createDeterministicIdSource({
              commandId: "hall" as never,
              eventIndex: 0,
              randomStream: "hall",
            });
            const document = {
              state,
              randomState: RANDOM,
              schedules: createWorldSchedules(state, pack as never, ids),
            };
            const locked = {
              document,
              schedules: [],
              coveredHeadSequence: 0n,
              revision: state.revision,
              packContentHash: pack.contentHash,
              visitorAnchor: this.at[who],
              visitorSenses: {
                ...emptyVisitorSenses,
                burning: this.burning,
                discoveries: this.found,
              },
              visitorListeners: Object.entries(this.at).map(([personaId, spaceId]) => ({
                principalId: `p-${personaId}`,
                worldMembershipId: `m-${personaId}`,
                personaId,
                spaceId,
              })),
              holdings: {
                possessions: Object.entries(this.holds).map(([objectId, holder]) => ({
                  objectId,
                  holder: { kind: "character", objectId: holder },
                })),
                presentPersonas: [],
              },
            };
            append = step(locked as never);
            const live = new LivePartition(document as never);
            const { state: kept, rowChanges: _rows, ...told } = step({ ...locked, live } as never);
            const { state: decoded, rowChanges: _changes, ...plain } = append;
            expect(live.steps()?.materialized ?? 0).toBe(0);
            expect(told).toEqual(plain);
            expect(kept?.stateHash).toBe(decoded?.stateHash);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    let replayed = state;
    for (const { payload: fact } of append.events) {
      const { kernelEvent } = (fact ?? {}) as { kernelEvent?: never };
      if (!kernelEvent) continue;
      const event = decodeCanonicalNode(kernelEvent) as WorldEvent;
      replayed = reduceWorldEvent(replayed, event);
      if (event.type === "exchange.ended" && event.payload.by === "character")
        this.brokenOff.push(
          `${event.payload.personaId}: ${event.payload.reason} ${event.simulationTime / MINUTE}`,
        );
      if (event.type.startsWith("order."))
        this.steps.push({
          type: event.type,
          payload: event.payload as unknown as Payload,
          time: event.simulationTime,
        });
    }
    if (append.state) this.state = decodeStoredPartitionDocument(append.state).state;
    expect(replayed).toEqual(this.state);
    const { refusal, answer } = append.stableResult as {
      refusal?: { code: string; reason: string };
      answer?: { outcome: string; reason: string };
    };
    return refusal ? [refusal.code, refusal.reason] : [answer?.outcome, answer?.reason];
  }

  send(characterId: string, place: string, task: object, word = "return") {
    return this.command("visitor.order", { characterId, place, task, word });
  }

  /** The world's own clock, to `minutes` after it began. */
  async until(minutes: number) {
    const targetTime = BigInt(minutes) * MINUTE;
    const [refused] = await this.command("world.advance", {
      targetTime,
      maxInputs: 64,
      maxEvents: 1024,
    });
    expect(refused).toBeUndefined();
    expect(this.state.simulationTime).toBe(targetTime);
  }

  where = (id: string) =>
    this.state.entities.find(({ objectId }) => objectId === id)?.spaceId as string | undefined;

  /** What Ada knows of her orders, where she stands. */
  words = () =>
    knownOrders(this.pack as never, this.state, "ada", this.at.ada!).map(
      ({ word, waiting }) => word?.says ?? (waiting ? "waiting" : null),
    );

  /** Each step taken, as its kind, its room and the minute. */
  told = () =>
    this.steps.map(({ type, payload, time }) =>
      [type.slice(6), payload.spaceId, Number(time / MINUTE)].join(" "),
    );
}

it("sends a character room by room to try a task, and tells the giver when they are back", async () => {
  const play = new Play();
  expect(await play.send("keeper", "mill", { kind: "take", objectId: "axe" })).toEqual([
    "sent",
    "The keeper sets out for the mill.",
  ]);
  await play.until(64);
  expect([play.where("keeper"), play.words()]).toEqual(["road", [null]]);
  // They are there, and nobody at home knows it.
  await play.until(65);
  expect([play.where("keeper"), play.words()]).toEqual(["mill", [null]]);
  expect((await play.send("keeper", "road", { kind: "find", objectId: "axe" }))[0]).toBe(
    "target-unreachable",
  );
  await play.until(129);
  expect([play.where("axe"), play.words()]).toEqual(["road", [null]]);
  await play.until(130);
  expect(play.words()).toEqual(["The keeper says: they brought the axe from the mill."]);
  const axe = play.state.entities.find(({ objectId }) => objectId === "axe")!;
  expect([axe.spaceId, axe.containment?.containerId]).toEqual(["hall", undefined]);
  expect(play.told()).toEqual([
    "given hall 0",
    "moved road 5",
    "moved mill 65",
    "tried mill 65",
    "moved road 125",
    "moved hall 130",
    "arrived hall 130",
    "reported hall 130",
  ]);
});

it("shared light lets a messenger find the coin only with the lamp box open or on an open shelf", async () => {
  const report = async (fastened: boolean, shelf = false) => {
    const play = new Play();
    play.pack = {
      ...policy,
      entities: [...policy.entities, label("box")],
      mobility: {
        ...policy.mobility,
        archetypes: policy.mobility.archetypes.map((kind) =>
          kind.id === "anvil-kind" ? { ...kind, container: { open: shelf } } : kind,
        ),
      },
      ...(!shelf && {
        fastenings: [{ id: "lid", kind: "lock", on: { entityId: "box" }, withstands: 5, fastened }],
      }),
    };
    play.state = createWorldState({
      ...world,
      entities: [
        ...world.entities.filter((item) => item.objectId !== "lamp"),
        thing("box", "cellar", { archetypeId: "anvil-kind@1" }),
        thing("lamp", "cellar", {
          burning: true,
          containment: { kind: "object", capacity: 1, containerId: "box" },
        }),
      ],
    } as never);
    play.burning = ["lamp"];
    const senses = { ...emptyVisitorSenses, burning: play.burning } as never;
    const dark = visitorDark(play.pack as never, "cellar", play.state, senses);
    const lookup = (id: string) => play.state.entities.find((thing) => thing.objectId === id);
    const rooms = [play.state, lookup].map((state) => {
      expect(burningSpaces(state, senses, play.pack as never, "lamp")).toEqual(
        fastened ? [] : ["cellar"],
      );
      expect(burningSpaces(state, senses, play.pack as never, "box")).toEqual([]);
      return burningSpaces(state, senses, play.pack as never);
    });
    await play.send("keeper", "cellar", { kind: "find", objectId: "coin" });
    await play.until(200);
    return { dark, rooms, words: play.words() };
  };
  expect(await report(true)).toEqual({
    dark: true,
    rooms: [[], []],
    words: ["The keeper says: it was too dark to see in the cellar."],
  });
  for (const shelf of [false, true])
    expect(await report(false, shelf)).toEqual({
      dark: false,
      rooms: [["cellar"], ["cellar"]],
      words: ["The keeper says: the coin is in the cellar."],
    });
});

it("tells of a lamp running low and going out in one recipe after another", () => {
  const resource = { kind: "oil", quantity: 2, lightNotices: { lowAt: 1, low: "Low", out: "Out" } };
  const lit = { burning: true, resource, containment: { kind: "object", capacity: 1 } };
  const state = createWorldState({ ...world, entities: [thing("lamp", "hall", lit)] } as never);
  const { attribution } = fixtureRequest(FIXTURE_SCOPE as never, "amount.make", []).command;
  const used = [{ objectId: "lamp", kind: "oil", quantity: 1 }];
  const recipe = { actorId: "keeper", recipeId: "soap", times: 1, used };
  const made = { kind: "soap", quantity: 1, archetypeId: "axe-kind@1" };
  const events = ["one", "two"].map((objectId) => ({
    ...{ ...state, type: "amount.made", schemaVersion: 1, policyVersions: {} },
    attribution: { ...attribution, authorityDecisionId: "decision" },
    payload: { ...recipe, made: { ...made, objectId } },
  }));
  const told = fuelChanges(
    events as never,
    () => state.entities[0],
    () => state,
  );
  expect(told.map(({ action }) => action)).toEqual(["run low", "go out"]);
});

it("judges the task by how things are there, not by what the giver believed", async () => {
  const result = async (
    place: string,
    task: object,
    { holds = {}, burning = [] as string[], before = async (_: Play) => {} } = {},
  ) => {
    const play = new Play();
    Object.assign(play, { holds, burning });
    expect((await play.send("keeper", place, task))[0]).toBe("sent");
    await before(play);
    await play.until(200);
    return play.words()[0]?.replace("The keeper says: ", "");
  };
  const find = { kind: "find", objectId: "coin" };
  const lamp = { lamp: "keeper" };
  expect(
    await Promise.all([
      result("cellar", find),
      result("cellar", find, { holds: lamp }),
      result("cellar", find, { holds: lamp, burning: ["lamp"] }),
      result("mill", find),
      result("mill", { kind: "find", objectId: "unicorn" }),
      result("mill", { kind: "take", objectId: "anvil" }),
      result("mill", { kind: "take", objectId: "millstone" }),
      result("mill", { kind: "tell", objectId: "miller", text: "The river is rising." }),
      result("mill", { kind: "tell", objectId: "axe", text: "Hello?" }),
      // It was there when the order was given, and gone when they came for it.
      result(
        "mill",
        { kind: "take", objectId: "axe" },
        {
          before: async (play) => {
            play.holds = { axe: "miller" };
          },
        },
      ),
    ]),
  ).toEqual([
    "it was too dark to see in the cellar.",
    "it was too dark to see in the cellar.",
    "the coin is in the cellar.",
    "the coin was not to be found in the mill.",
    "“unicorn” was not to be found in the mill.",
    "the anvil could not be brought from the mill.",
    "the millstone could not be brought from the mill.",
    "they whispered to the miller in the mill.",
    "the axe was not to be found in the mill.",
    "the axe was not to be found in the mill.",
  ]);
});

/** The pack with some of its rooms' exits and some of its entities otherwise. */
const packWith = (ways: Record<string, object>, entities: Record<string, object> = {}) => ({
  ...policy,
  spaces: policy.spaces.map((space) => ({
    ...space,
    exits: (space as unknown as { exits: { name: string; way?: object }[] }).exits.map((exit) => ({
      ...exit,
      ...(ways[exit.name] && { way: { ...exit.way, ...ways[exit.name] } }),
    })),
  })),
  entities: policy.entities.map((entity) => ({ ...entity, ...entities[entity.id] })),
});

it("counts nested cargo once when leaving tracks on an errand", async () => {
  const play = new Play();
  play.pack = packWith({ out: { bears: 300 } });
  play.holds = { lamp: "keeper" };
  play.facts = [
    ...facts,
    { subject: "lamp", fact: "mass", value: 200 },
    { subject: "coin", fact: "mass", value: 100 },
    { subject: "hall", fact: "footing", value: "soft" },
    { subject: "road", fact: "footing", value: "soft" },
  ];
  play.state = createWorldState({
    ...world,
    entities: [
      ...world.entities.filter((item) => item.objectId !== "coin"),
      thing("coin", "hall", {
        containment: { kind: "object", capacity: 1, containerId: "lamp" },
      }),
    ],
  } as never);
  expect((await play.send("keeper", "mill", { kind: "find", objectId: "axe" }))[0]).toBe("sent");
  await play.until(5);
  expect(play.where("coin")).toBe("road");
  expect(play.state.footprints).toMatchObject([
    { spaceId: "hall", direction: "toward", exit: "out" },
    { spaceId: "road", direction: "from", exit: "in" },
  ]);
});

it("lets a character fetch only what the giver's own hands could take up and carry back", async () => {
  const fetching = async (more: Partial<Play>) => {
    const play = Object.assign(new Play(), more);
    expect((await play.send("keeper", "mill", { kind: "take", objectId: "axe" }))[0]).toBe("sent");
    await play.until(200);
    return [play.where("axe"), ...play.words()];
  };
  const refused = ["mill", "The keeper says: the axe could not be brought from the mill."];
  const { bindings } = policy.mobility;
  const [world] = bindings;
  const leave = { ...world, policyId: "leave", scopeType: "object", scopeId: "axe" };
  const denied = {
    ...policy,
    mobility: {
      ...policy.mobility,
      bindings: [...bindings, { ...leave, rules: { pickup: "deny" } }],
    },
  };
  const heavy = [...facts, { subject: "axe", fact: "mass", value: 4_000 }];
  const forThree = [...facts, { subject: "axe", fact: "people", value: 3 }];
  expect(
    await Promise.all([
      fetching({ pack: denied }),
      // They could go there and back with empty hands, and not come back with it.
      fetching({ pack: packWith({ west: { bears: 3_000 } }), facts: heavy }),
      fetching({ facts: forThree }),
      fetching({ pack: packWith({ west: { bears: 5_000 } }), facts: heavy }),
    ]),
  ).toEqual([
    refused,
    refused,
    refused,
    ["hall", "The keeper says: they brought the axe from the mill."],
  ]);
});

it("counts fetching as the work it is, and sends nobody who is lifting something with others", async () => {
  const pack = { ...policy, tiredness: { limit: 1, restMs: 7_200_000 } };
  const fetch = (play: Play) => play.send("keeper", "mill", { kind: "take", objectId: "axe" });
  const keeper = (play: Play) => play.state.entities.find(({ objectId }) => objectId === "keeper")!;
  const play = Object.assign(new Play(), { pack });
  await fetch(play);
  await play.until(130);
  // They took it up at minute 65, and rest for two hours from then.
  expect([play.where("axe"), keeper(play).tiredUntil]).toEqual(["hall", 185n * MINUTE]);

  const tired = Object.assign(new Play(), { pack });
  tired.state = createWorldState({
    ...world,
    entities: world.entities.map((entity) =>
      entity.objectId === "keeper" ? { ...entity, tiredUntil: 100n * MINUTE } : entity,
    ),
  } as never);
  await fetch(tired);
  await tired.until(130);
  expect(tired.words()).toEqual(["The keeper says: the axe could not be brought from the mill."]);

  // It tires them all the same when it falls due while someone else walks.
  const { mobility } = policy;
  const archetypes = [...mobility.archetypes, { id: "boy-kind", mobility: "world" }];
  const walking = Object.assign(new Play(), {
    pack: { ...pack, mobility: { ...mobility, archetypes } },
  });
  await fetch(walking);
  const targetTime = 65n * MINUTE - 500n;
  await walking.command("world.advance", { targetTime, maxInputs: 64, maxEvents: 1024 });
  const pose = { frameId: "mill-floor", frameVersion: 1, coordinates: [900n, 0n] };
  const [refused] = await walking.command("movement.start", {
    objectId: "boy",
    destination: { kind: "pose", pose },
    unitsPerSecond: 1000n,
  });
  expect([refused, keeper(walking).tiredUntil]).toEqual([undefined, 185n * MINUTE]);

  const lifting = new Play();
  const bearers = ["cook", "keeper"].map((objectId) => ({ kind: "character", objectId }));
  const lift = { objectId: "lamp", people: 2, bearers, asked: [], up: true };
  lifting.state = createWorldState({ ...world, lifts: [lift] } as never);
  expect(await fetch(lifting)).toEqual([
    "declined",
    "The keeper is lifting something with others.",
  ]);

  // Nor does anyone run with word who has agreed to a lift that still waits for another.
  const runner = async (more: object) => {
    const sent = new Play();
    sent.state = createWorldState({ ...world, ...more } as never);
    await sent.send("keeper", "mill", { kind: "find", objectId: "axe" }, "runner");
    await sent.until(130);
    return sent.where("boy");
  };
  const agreed = ["boy", "miller"].map((objectId) => ({ kind: "character", objectId }));
  const waiting = { objectId: "anvil", people: 3, bearers: agreed, asked: [], up: false };
  expect([await runner({}), await runner({ lifts: [waiting] })]).toEqual(["hall", "mill"]);
});

it("sends no runner through an exit their body cannot take", async () => {
  const play = new Play();
  play.pack = packWith({ west: { climb: true } });
  play.facts = [...facts, { subject: "boy-kind", fact: "hands", value: 0 }];
  await play.send("keeper", "mill", { kind: "find", objectId: "axe" }, "runner");
  await play.until(130);
  expect([play.where("boy"), play.words()]).toEqual([
    "mill",
    ["The keeper says: the axe is in the mill."],
  ]);
});

it("tells nobody of a hidden thing they have not found, by its name or its id", async () => {
  const pack = packWith({}, { coin: { name: "Silver Coin", discoverBy: "touch" } });
  const errand = { kind: "find", objectId: "coin" };
  const play = new Play();
  Object.assign(play, { pack, holds: { lamp: "keeper" }, burning: ["lamp"] });
  await play.send("keeper", "cellar", errand);
  await play.until(200);
  expect(play.words()).toEqual(["The keeper says: “coin” was not to be found in the cellar."]);
  // Who has found it may ask after it, and whoever stops the carrier learns nothing of it.
  const knows = new Play();
  const found = [{ personaId: "ada", objectId: "coin" }];
  Object.assign(knows, { pack, found, holds: { lamp: "keeper" }, burning: ["lamp"] });
  await knows.send("keeper", "cellar", errand);
  await knows.until(5);
  expect(await knows.command("visitor.question", { characterId: "keeper" }, "ben")).toEqual([
    "answered",
    "The keeper says they were sent from the hall to see whether something is in the cellar.",
  ]);
  await knows.until(200);
  expect(knows.words()).toEqual(["The keeper says: the silver coin is in the cellar."]);
});

it("sees by the light there is when they look, though it was brought while they were on the way", async () => {
  const play = new Play();
  Object.assign(play, { holds: { lamp: "cook" }, burning: ["lamp"] });
  await play.send("cook", "cellar", { kind: "find", objectId: "coin" });
  await play.send("keeper", "cellar", { kind: "find", objectId: "coin" });
  await play.until(200);
  expect(play.words()).toEqual([
    "The cook says: the coin is in the cellar.",
    "The keeper says: the coin is in the cellar.",
  ]);
});

it("refuses an order only for what the character, the way and the giver's words say", async () => {
  const play = new Play();
  const find = { kind: "find", objectId: "axe" };
  // A shut room and one there is not are the same to ask about.
  const lost = ["unknown-space", "The keeper knows no way there and back."];
  expect(await play.send("keeper", "vault", find)).toEqual(lost);
  expect(await play.send("keeper", "moon", find)).toEqual(lost);
  expect((await play.send("keeper", "hall", find))[0]).toBe("same-space");
  expect(await play.send("cook", "mill", { kind: "take", objectId: "axe" })).toEqual([
    "declined",
    "The cook will not fetch things when asked.",
  ]);
  expect((await play.send("keeper", "mill", find))[0]).toBe("sent");
  expect(await play.send("keeper", "mill", find)).toEqual([
    "declined",
    "The keeper is on an errand for someone, and will do nothing else first.",
  ]);
});

it("lets a talk with someone else finish before it sets out, and breaks one off to go on", async () => {
  const play = new Play();
  play.at.ben = "hall";
  const says = { text: "A word with you.", actorId: "keeper" };
  await play.command("visitor.say", says, "ben");
  expect(await play.send("keeper", "road", { kind: "find", objectId: "axe" })).toEqual([
    "sent",
    "The keeper is talking with someone, and will set out after that, for the road.",
  ]);
  await play.until(9);
  await play.command("visitor.say", says, "ben");
  await play.until(20);
  expect(play.told()).toEqual([
    "given hall 0",
    "moved road 10",
    "tried road 10",
    "moved hall 15",
    "arrived hall 15",
    "reported hall 15",
  ]);
  expect(play.brokenOff).toEqual(["ben: I am on an errand, and must go on. 10"]);
  expect(play.state.exchanges).toBeUndefined();
});

it("sends word by a runner, who knows only whether it was done, or by a letter", async () => {
  const runner = new Play();
  await runner.send("keeper", "mill", { kind: "find", objectId: "coin" }, "runner");
  await runner.until(130);
  expect([runner.where("keeper"), runner.where("boy")]).toEqual(["mill", "hall"]);
  expect(runner.words()).toEqual([
    "The boy brings word that the keeper did not do as you asked, and does not know why.",
  ]);

  const letter = new Play();
  await letter.send("keeper", "mill", { kind: "find", objectId: "axe" }, "letter");
  letter.at.ada = "road";
  await letter.until(140);
  // It lies where she gave the order, and tells her nothing until she comes for it.
  expect(letter.words()).toEqual([null]);
  expect(await letter.command("visitor.hear", {})).toEqual([
    "no-word",
    "No word has come for you here.",
  ]);
  letter.at.ada = "hall";
  expect(letter.words()).toEqual(["waiting"]);
  const says = "The keeper writes: the axe is in the mill.";
  expect(await letter.command("visitor.hear", {})).toEqual(["heard", says]);
  expect(letter.words()).toEqual([says]);

  // With nobody there free to run, they bring word themselves.
  const alone = new Play();
  alone.holds = { coin: "boy" };
  await alone.send("cook", "mill", { kind: "find", objectId: "axe" }, "runner");
  await alone.until(130);
  expect(alone.words()).toEqual(["The cook says: the axe is in the mill."]);
});

it("confirms a whisper by letter or runner without repeating the message", async () => {
  for (const [word, report] of [
    ["letter", "The keeper writes: they whispered to the miller in the mill."],
    ["runner", "The boy brings word that the keeper did as you asked. Your message was whispered."],
  ] as const) {
    const play = new Play();
    await play.send(
      "keeper",
      "mill",
      { kind: "tell", objectId: "miller", text: "High water." },
      word,
    );
    await play.until(130);
    expect(play.words()).toEqual([report]);
  }
});

it("lets others meet, question and delay a carrier, and lose the order with them", async () => {
  const play = new Play();
  const text = "The river is rising.";
  expect(await play.send("keeper", "mill", { kind: "tell", objectId: "miller", text })).toEqual([
    "sent",
    "The keeper sets out for the mill to whisper your message.",
  ]);
  expect(knownOrders(play.pack as never, play.state, "ada", "hall")).toMatchObject([
    { asked: "The keeper is to whisper a message to the miller in the mill.", word: null },
  ]);
  expect(
    knownOrders({ ...play.pack, bodySenses: ["hearing"] } as never, play.state, "ada", "hall"),
  ).toMatchObject([
    { asked: "The keeper is to whisper a message to the miller in another place.", word: null },
  ]);
  await play.until(5);
  // Ben is on the road as the keeper passes. What they are to say they keep back.
  const [outcome, answer] = await play.command(
    "visitor.question",
    { characterId: "keeper" },
    "ben",
  );
  expect([outcome, answer]).toEqual([
    "answered",
    "The keeper says they were sent from the hall to say something to the miller in the mill.",
  ]);
  expect((await play.command("visitor.question", { characterId: "keeper" }))[0]).toBe(
    "target-unreachable",
  );
  await play.until(69);
  expect(play.where("keeper")).toBe("road");
  await play.command("visitor.detain", { characterId: "keeper" }, "ben");
  await play.until(300);
  expect(play.where("keeper")).toBe("road");
  // Let go, they are on their way again, late.
  play.at.ben = "cellar";
  await play.until(500);
  expect(play.words()).toEqual(["The keeper says: they whispered to the miller in the mill."]);
  // The miller is given the words themselves, before it counts as done.
  const said = play.steps.findIndex(({ type }) => type === "order.told");
  expect(play.steps[said]?.payload).toMatchObject({
    objectId: "keeper",
    recipientId: "miller",
    spaceId: "mill",
    text,
  });
  expect(play.steps[said + 1]).toMatchObject({
    type: "order.tried",
    payload: { result: "done" },
    time: play.steps[said]!.time,
  });
  expect(play.steps.at(-1)!.time / MINUTE).toBeGreaterThan(300n);

  const lost = new Play();
  await lost.send("keeper", "mill", { kind: "take", objectId: "axe" });
  await lost.send("cook", "mill", { kind: "find", objectId: "axe" });
  await lost.until(5);
  await lost.command("visitor.detain", { characterId: "keeper" }, "ben");
  await lost.until(2 * 24 * 60);
  expect(lost.words()).toEqual([null, "The cook says: the axe is in the mill."]);
  const first = lost.steps.filter(({ payload }) => payload.orderId === "command-001");
  expect(first.some(({ type }) => type === "order.tried")).toBe(false);
  expect(first.at(-1)).toMatchObject({
    type: "order.stopped",
    payload: { spaceId: "road", stage: "out", cause: "kept" },
  });
  expect([lost.where("axe"), lost.where("keeper")]).toEqual(["mill", "road"]);
});

it("loses the word, and puts down what was fetched, when its carrier is stopped on the way back", async () => {
  const play = new Play();
  await play.send("keeper", "mill", { kind: "take", objectId: "axe" });
  await play.until(126);
  await play.command("visitor.detain", { characterId: "keeper" }, "ben");
  expect(await play.command("visitor.question", { characterId: "keeper" }, "ben")).toEqual([
    "answered",
    "The keeper says they were sent from the hall to fetch the axe from the mill, and that it was done.",
  ]);
  await play.until(3 * 24 * 60);
  expect(play.words()).toEqual([null]);
  const axe = play.state.entities.find(({ objectId }) => objectId === "axe")!;
  expect([axe.spaceId, axe.containment?.containerId]).toEqual(["road", undefined]);

  // Met on the way, a carrier gives the giver their word there.
  const met = new Play();
  await met.send("keeper", "mill", { kind: "find", objectId: "axe" });
  await met.until(126);
  met.at.ada = "road";
  expect(await met.command("visitor.question", { characterId: "keeper" })).toEqual([
    "heard",
    "The keeper says: the axe is in the mill.",
  ]);
  await met.until(400);
  expect([met.where("keeper"), met.words().length]).toEqual(["road", 1]);
});

it("puts down what an order fetched once, and no more when its word is heard later", async () => {
  const play = new Play();
  const fetch = { kind: "take", objectId: "axe" };
  await play.send("keeper", "mill", fetch);
  play.at = { ada: "road", ben: "hall" };
  await play.until(130);
  expect(play.where("axe")).toBe("hall");
  // The axe is taken back to the mill, and Ben has the keeper fetch it again.
  play.state = {
    ...play.state,
    entities: play.state.entities.map((entity) =>
      entity.objectId === "axe" ? (thing("axe", "mill") as never) : entity,
    ),
  };
  expect(
    (
      await play.command(
        "visitor.order",
        { characterId: "keeper", place: "mill", task: fetch, word: "return" },
        "ben",
      )
    )[0],
  ).toBe("sent");
  await play.until(256);
  // The keeper has it, and still has Ada's word: they meet on the road.
  expect(play.where("axe")).toBe("road");
  expect(await play.command("visitor.hear", {})).toEqual([
    "heard",
    "The keeper says: they brought the axe from the mill.",
  ]);
  await play.until(400);
  expect(play.where("axe")).toBe("hall");
});

it("loses a carrier wherever they are kept, and any who are out for thirty days", async () => {
  const errand = { kind: "find", objectId: "axe" };
  // Two rooms on their way to the cellar, whose hatch leads straight home.
  const short = new Play();
  short.pack = {
    ...policy,
    spaces: policy.spaces.map((space) =>
      space.id === "cellar" ? { ...space, exits: [{ name: "hatch", to: "hall" }] } : space,
    ),
  };
  short.at.ben = "mill";
  await short.send("keeper", "cellar", errand);
  expect(short.state.orders?.map(({ out, back }) => [out.length, back.length])).toEqual([[3, 1]]);
  await short.until(65);
  await short.command("visitor.detain", { characterId: "keeper" }, "ben");
  await short.until(2 * 24 * 60);
  expect(short.state.orders).toMatchObject([{ stage: "lost", reached: 2 }]);
  expect(short.steps.at(-1)).toMatchObject({
    type: "order.stopped",
    payload: { spaceId: "mill", stage: "out", cause: "kept" },
  });

  // Fourteen and a half days each way, and most of a day lost as each of them ends.
  const late = new Play();
  const way = 14.5 * 24 * 60;
  late.pack = packWith({ east: { minutes: way }, west: { minutes: way } });
  await late.send("keeper", "mill", errand);
  for (const [room, minute] of [
    ["road", way],
    ["mill", 2 * way + 1100],
  ] as const) {
    await late.until(minute);
    late.at.ben = room;
    expect((await late.command("visitor.detain", { characterId: "keeper" }, "ben"))[0]).toBe(
      "kept",
    );
    await late.until(minute + 1200);
    late.at.ben = "vault";
  }
  await late.until(31 * 24 * 60);
  expect(late.steps.at(-1)).toMatchObject({
    type: "order.stopped",
    payload: { spaceId: "mill", stage: "back", cause: "too-long" },
    time: BigInt(30 * 24 * 60) * MINUTE,
  });
});

it("keeps at most eight orders a player, letting go of those already heard of first", async () => {
  const play = new Play();
  const errand = { kind: "find", objectId: "axe" };
  for (let sent = 0; sent < 10; sent += 1) {
    await play.send("cook", "road", errand);
    await play.until(20 * (sent + 1));
  }
  expect(play.words()).toHaveLength(8);
  expect(play.words().every((word) => word !== null)).toBe(true);
});
