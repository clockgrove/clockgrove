// test-tier: 0
// test-seconds: 0.3
// test-claim: Characters answer a visitor's gifts, tending and requests by the pack's facts and
//   their own manner: a gift is kept or declined, a dog is fed, led and bandaged but climbs no
//   ladder, and an act asked for is done, declined or promised for later; whoever crosses takes
//   only what may cross, is settled under the shelter they leave, and replays to the same place;
//   tracks point toward the promised exit when two ways lead to one room;
//   brought photos and broken pieces follow pack limits on travel and pickup offers;
//   a talk is finished before a character goes, or broken off and its player told why; and each act
//   and the world's clock give the same on a live world, putting no whole state together;
//   delivery agreements, resident trust and payment, release, gifts and deposits agree on live and replayed worlds.

import {
  decodeCanonicalNode,
  type ObjectId,
  type PrincipalId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  answerDelivery,
  applyTradeMoves,
  createWorldState,
  offerDelivery,
  reduceWorldEvent,
  validateTradingPolicy,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import {
  BROUGHT_ARCHETYPES,
  broughtItem,
  broughtObjectId,
  createDeterministicIdSource,
  createWorldSchedules,
  DEFAULT_RELATIONSHIP_POLICY,
  emptyVisitorSenses,
  initializeNamedRandomStreams,
  PIECE_ARCHETYPE,
  recordDiscovery,
  sensesOf,
  serializeNamedRandomState,
  type VisitorMap,
  visitorsOf,
  withDamage,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  changesWorld,
  decodeStoredPartitionDocument,
  executeWorldCommand,
  LivePartition,
  replayVisitorEvent,
  type WorldCommandAppend,
} from "../src/index.js";
import { askingFamily } from "../src/visitor/families/asking.js";
import { elementsFamily } from "../src/visitor/families/elements.js";
import { fasteningFamily } from "../src/visitor/families/fastening.js";
import { knowingFamily } from "../src/visitor/families/knowing.js";
import { tendingFamily } from "../src/visitor/families/tending.js";
import { visitorScene } from "../src/visitor/offers.js";
import { visitorChoices } from "../src/world-command/choices.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const hall = "hall" as SpaceId;
const visitor = { personaId: "ada" as WorldPersonaId, principalId: "player" as PrincipalId };
const label = (id: string) => ({ id, name: id, description: id });
const rules = Object.fromEntries(
  ["pickup", "drop", "give", "moveWithinSpace", "crossSpace"].map((act) => [act, "allow"]),
);
const HELD = ["glass", "stone", "ham", "bread", "rope", "rag"];
const policy = {
  carrying: true,
  entrySpaceId: hall,
  spaces: [
    {
      ...label(hall),
      exits: [
        { name: "north", to: "yard" },
        { name: "up", to: "loft", way: { climb: true } },
      ],
    },
    { ...label("yard"), exits: [{ name: "south", to: hall }] },
    { ...label("loft"), exits: [{ name: "down", to: hall }] },
  ],
  entities: [
    ...[...HELD, "dog"].map(label),
    {
      ...label("keeper"),
      manner: { wants: ["glass"], keeps: ["lamp"], heeds: ["go", "take", "give"] },
    },
    label("lamp"),
  ],
  mobility: {
    bindings: [
      { policyId: "carry", policyVersion: "1", scopeType: "world", scopeId: "world", rules },
    ],
    archetypes: [...HELD, "lamp"].map((id) => ({ id: `${id}-kind`, mobility: "world" })),
    acceptsGifts: ["keeper"],
  },
};
const facts = [
  { subject: "ham", fact: "food", value: "meat" },
  { subject: "ham", fact: "feeds", value: 3000 },
  { subject: "bread", fact: "food", value: "bread" },
  { subject: "rope", fact: "serves", value: "lead" },
  { subject: "rag", fact: "serves", value: "bandage" },
  { subject: "dog-kind", fact: "eats", value: ["meat"] },
  { subject: "dog-kind", fact: "led", value: "comes" },
  { subject: "dog-kind", fact: "hands", value: 0 },
];
const spaceDefinitions = ["hall", "yard", "loft"].map((id) => ({
  id,
  version: 1,
  parent: null,
  frame: { frameId: `${id}-floor` },
}));
const frame = ({ frame: { frameId } }: (typeof spaceDefinitions)[number]) => ({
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
});
const thing = (objectId: string, more: object = {}) => ({
  objectId,
  spaceId: hall,
  archetypeId: `${objectId}-kind@1`,
  pose: { frameId: "hall-floor", frameVersion: 1, coordinates: [0n, 0n] },
  containment: { kind: "object", capacity: 1 },
  ...more,
});
const actor = {
  integratedAt: 100n,
  meters: [
    {
      name: "hunger",
      value: 5000,
      remainder: 0n,
      perInterval: 0,
      weight: 0,
      relief: "food",
      reliefPerUnit: 3000,
    },
    {
      name: "wetness",
      value: 0,
      remainder: 0n,
      perInterval: 0,
      weight: 0,
      rain: true,
      relief: "shelter",
    },
  ],
};
const world = createWorldState({
  schemaVersion: 1,
  tenantId: FIXTURE_SCOPE.tenantId,
  worldId: FIXTURE_SCOPE.worldId,
  timelineId: FIXTURE_SCOPE.timelineId,
  partitionId: FIXTURE_SCOPE.partitionId,
  revision: 7n,
  simulationTime: 100n,
  weather: { rainIntensity: 0 },
  spatialFrames: spaceDefinitions.map(frame),
  entities: [
    ...[...HELD, "lamp"].map((id) => thing(id)),
    thing("dog", { actor, useCondition: { mark: 2, damageEventId: "bite" } }),
    thing("keeper", { conversationMode: "cognitive" }),
  ].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)),
  visitors: [
    {
      ...visitor,
      worldMembershipId: "member",
      spaceId: hall,
      placedBy: "joined",
      turn: 1,
      discoveries: [],
      crossings: [],
    },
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
};

const pack = {
  schemaVersion: 1,
  packId: "pack",
  packVersion: "1.0.0",
  contentHash: "a".repeat(64),
  archetypes: [
    ...world.entities.map(({ archetypeId }) => archetypeId),
    "watcher-kind@1",
    "hut-kind@1",
  ],
};

/** One command of Ada's, who holds what `carries` names, and the world it leaves. */
async function live(
  type: string,
  payload: object,
  state = world,
  carries = HELD,
  {
    map = policy as object,
    says = facts as object[],
    holds = {},
    rules = behavior as object,
    trust = undefined as number | undefined,
    roles = [] as string[],
    schedules = idleSchedules(state) as object,
    /** The character whose own rule gives the command, in place of Ada. */
    player = visitor,
    by = player.personaId as string,
    clock = undefined as object | undefined,
  } = {},
) {
  const submit = async (warningActHash?: string) => {
    const request = fixtureRequest(
      { ...FIXTURE_SCOPE, ...player, spaceId: hall } as never,
      warningActHash ? type + "-yes" : type,
      [],
    );
    const identity = {
      ...player,
      worldMembershipId:
        state.visitors?.find((v) => v.personaId === player.personaId)?.worldMembershipId ??
        "member",
    };
    const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
    const held = (objectId: string, holder: object) => ({ objectId, holder });
    let append!: WorldCommandAppend;
    await executeWorldCommand(
      {
        ...request,
        authorization: { ...request.authorization, ...caller },
        authorityDecision: {
          ...request.authorityDecision,
          inputs: {
            ...request.authorityDecision.inputs,
            roles,
            ...caller,
            ...identity,
            grants: ["runtime:world-command"],
          },
        },
        command: {
          ...request.command,
          schemaVersion: 1,
          type,
          expected: { partitionRevision: state.revision },
          attribution: { ...request.command.attribution, ...identity, effectiveActorId: by },
          payload: {
            schemaVersion: 1,
            ...payload,
            ...(warningActHash && { confirmCommandId: type }),
          },
        },
        ...(by !== player.personaId && { ruleFiringId: "firing", perceivedEventId: "seen" }),
      } as never,
      {
        ...(trust !== undefined && {
          perception: {
            policyFor: async () => undefined,
            relationshipPolicyFor: async () => ({
              ...DEFAULT_RELATIONSHIP_POLICY,
              initialTrust: new Map([["keeper", new Map([[player.personaId, trust]])]]),
            }),
          },
        }),
        visitors: { policy: map, contentHash: pack.contentHash, spaceDefinitions, facts: says },
        behavior: {
          behaviorFor: async () => ({ ...pack, policy: rules }) as never,
          spacesFor: async () => spaceDefinitions,
          visitorFactsFor: async () => says,
        },
        journal: {
          async executeWorldCommand(_: unknown, step: (locked: never) => WorldCommandAppend) {
            const document = { state, randomState: RANDOM, schedules };
            const locked = {
              warningActHash,
              document,
              clockPolicy: clock,
              schedules: [],
              coveredHeadSequence: 0n,
              revision: state.revision,
              packContentHash: pack.contentHash,
              visitorAnchor: hall,
              visitorSenses: sensesOf(
                visitorsOf(state),
                state.visitors?.find((v) => v.personaId === player.personaId),
              ),
              // As the journal does, world time is given holdings only where characters want things.
              holdings:
                !type.startsWith("visitor.") && !Object.keys(holds).length
                  ? undefined
                  : {
                      possessions: [
                        ...carries.map((id) =>
                          held(id, { kind: "persona", personaId: player.personaId }),
                        ),
                        ...Object.entries({ lamp: "keeper", ...holds }).map(([id, objectId]) =>
                          held(id, { kind: "character", objectId }),
                        ),
                      ],
                      presentPersonas: [],
                    },
            };
            append = step(locked as never);
            const live = new LivePartition(document as never);
            const onLive = step({ ...locked, live } as never);
            expect(live.steps()?.materialized ?? 0).toBe(0);
            const { state: kept, rowChanges: _rows, ...told } = onLive;
            const { state: decoded, rowChanges: _changes, ...plain } = append;
            expect(told).toEqual(plain);
            expect(kept?.stateHash).toBe(decoded?.stateHash);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    return append;
  };
  let append = await submit();
  const warning = (append.stableResult as { refusal?: { code: string; actHash: string } }).refusal;
  if (warning?.code === "confirmation-required") {
    expect(append.events).toEqual([]);
    append = await submit(warning.actHash);
  }
  const result = append.stableResult as {
    refusal?: { code: string; reason: string };
    answer?: { outcome: string; reason?: string };
  };
  const next = append.state && decodeStoredPartitionDocument(append.state).state;
  // What the journal says happened gives the same world, whatever it was decided from.
  const replayed = append.events.reduce((at, event) => {
    const { type: told, payload: fact } = event;
    if (changesWorld(told)) return replayVisitorEvent(at, event);
    const { kernelEvent } = (fact ?? {}) as { kernelEvent?: never };
    return kernelEvent ? reduceWorldEvent(at, decodeCanonicalNode(kernelEvent) as WorldEvent) : at;
  }, state);
  if (next) expect(replayed).toEqual(next);
  return {
    refusal: result.refusal && [result.refusal.code, result.refusal.reason],
    answer: result.answer,
    types: append.events.map((event) => event.type),
    speech: append.events.find((event) => event.type === "VisitorSpeech")?.payload,
    /** Whose talks ended, with whom, by whom, and what they are told. */
    ended: append.events.flatMap(({ type: told, payload: fact }) => {
      if (told !== "exchange.ended") return [];
      const { kernelEvent } = fact as { kernelEvent: never };
      const { payload } = decodeCanonicalNode(kernelEvent) as WorldEvent;
      const { actorId, personaId, by, reason } = payload as Record<string, unknown>;
      return [[actorId, personaId, by, ...(reason === undefined ? [] : [reason])]];
    }),
    state: next ?? state,
    of: (id: string) => next?.entities.find(({ objectId }) => objectId === id),
  };
}
const tend = (use: string, toolId: string, targetId: string, state?: WorldState) =>
  live("visitor.use", { toolId, targetId, use }, state);
const give = (objectId: string) =>
  live("visitor.mobility", {
    action: { kind: "give", objectId, recipient: { kind: "character", objectId: "keeper" } },
  });
const ask = (action: object, characterId = "keeper", state?: WorldState) =>
  live("visitor.ask", { characterId, action }, state);
const with_ = (objectId: string, more: object) =>
  createWorldState({
    ...world,
    entities: world.entities.map((e) => (e.objectId === objectId ? { ...e, ...more } : e)),
  } as never);

it("gives a held thing to a character, who keeps it or declines by its own wants", async () => {
  expect((await give("glass")).refusal).toBeUndefined();
  expect((await give("stone")).refusal).toEqual(["gift-refused", "keeper does not want stone."]);
});

it("credits only completed gifts and deposits to the agreed store", async () => {
  const debtor = { kind: "persona", personaId: visitor.personaId } as const;
  const creditor = { kind: "character", objectId: "keeper" as ObjectId } as const;
  const at = world.simulationTime;
  const offered = offerDelivery(
    [],
    {
      deliveryId: "glass",
      debtor,
      creditor,
      give: { objectId: "glass" },
      storeId: "stone",
      deadline: 1000000n as typeof at,
    },
    creditor,
    at,
  )!;
  const deliveries = answerDelivery(offered, "glass", debtor, "accept", at)!;
  const state = createWorldState({ ...world, deliveries });
  const move = (action: object) =>
    live("visitor.mobility", { action }, state, ["glass"], {
      map: {
        ...policy,
        mobility: {
          ...policy.mobility,
          archetypes: policy.mobility.archetypes.map((a) => ({ ...a, container: { open: true } })),
          bindings: [
            { ...policy.mobility.bindings[0], rules: { ...rules, placeInContainer: "allow" } },
          ],
        },
      },
    });
  const taken = await live(
    "visitor.ask",
    { characterId: "keeper", action: { kind: "take", objectId: "glass" } },
    state,
    [],
  );
  expect(taken.answer?.outcome).toBe("done");
  expect(taken.state.deliveries).toEqual(deliveries);
  const gift = await move({ kind: "give", objectId: "glass", recipient: creditor });
  expect(gift.refusal).toBeUndefined();
  expect(gift.state.deliveries).toBeUndefined();
  for (const containerId of ["ham", "stone"]) {
    const put = await move({ kind: "placeInContainer", objectId: "glass", containerId });
    expect(put.refusal).toBeUndefined();
    expect(put.state.deliveries).toEqual(containerId === "stone" ? undefined : deliveries);
  }
});

it("credits a meal to the tired recipient alone", async () => {
  const tiredUntil = 20100n as typeof world.simulationTime;
  const state = createWorldState({
    ...world,
    entities: world.entities.map((e) => (e.objectId === "dog" ? { ...e, tiredUntil } : e)),
    visitors: world.visitors!.map((b) => ({ ...b, tiredUntil })),
  });
  const map = { ...policy, tiredness: { limit: 2, restMs: 10000, easeOnEat: true } };
  const fed = await live(
    "visitor.use",
    { toolId: "ham", targetId: "dog", use: "feed" },
    state,
    HELD,
    { map },
  );
  expect(fed.of("dog")?.tiredUntil).toBe(10100n);
  expect(fed.state.visitors![0]?.tiredUntil).toBe(20100n);
});

it("shows, feeds, leads and bandages by the thing's facts and the body's", async () => {
  expect((await tend("show", "stone", "keeper")).refusal).toBeUndefined();

  const fed = await tend("feed", "ham", "dog");
  expect(fed.of("dog")?.actor?.meters.find((m) => m.name === "hunger")?.value).toBe(2000);
  expect(fed.of("ham")?.useCondition).toMatchObject({ consumed: true });
  expect((await tend("feed", "bread", "dog")).refusal).toEqual([
    "declined",
    "dog does not eat bread.",
  ]);
  expect((await tend("feed", "stone", "dog")).refusal?.[0]).toBe("tool-unsupported");

  const bound = await tend("bind", "rag", "dog");
  expect(bound.of("dog")?.useCondition).toMatchObject({ mark: 2, bound: true });
  expect((await tend("bind", "rag", "keeper")).refusal?.[0]).toBe("no-wound");
});

it("leads a dog from room to room, but not up a ladder, and leads nobody whose kind balks", async () => {
  expect((await tend("lead", "rope", "keeper")).refusal?.[0]).toBe("declined");
  const { state } = await tend("lead", "rope", "dog");
  const north = await live("visitor.move", { exit: "north" }, state, ["rope"]);
  expect(north.of("dog")).toMatchObject({ spaceId: "yard", pose: { frameId: "yard-floor" } });
  expect((await live("visitor.move", { exit: "up" }, state, ["rope"])).refusal).toEqual([
    "will-not-climb",
    expect.stringContaining("dog has no hands to climb up with."),
  ]);
  expect((await live("visitor.move", { exit: "up" }, world, ["rope"])).refusal).toBeUndefined();
});

it("asks a character for an act it does, declines or does later, and is told which", async () => {
  const gone = await ask({ kind: "go", exit: "north" });
  expect(gone.answer).toEqual({ characterId: "keeper", outcome: "done" });
  // What it carries goes with it.
  expect([gone.of("keeper")?.spaceId, gone.of("lamp")?.spaceId]).toEqual(["yard", "yard"]);

  const lamp = { kind: "give", objectId: "lamp", recipient: { kind: "persona", personaId: "ada" } };
  expect((await ask(lamp)).refusal).toEqual(["declined", "keeper will not part with lamp."]);
  expect((await ask({ kind: "drop", objectId: "lamp" })).refusal?.[0]).toBe("declined");
  expect((await ask({ kind: "go", exit: "north" }, "dog")).refusal?.[0]).toBe("declined");

  const resting = with_("keeper", { actor, selectedAction: { kind: "rest" } });
  const later = await ask({ kind: "go", exit: "north" }, "keeper", resting);
  expect(later.answer).toMatchObject({
    outcome: "later",
    reason: "keeper is resting, and will go after that.",
  });
  expect(later.of("keeper")?.spaceId).toBe(hall);
  expect(later.state.promises).toMatchObject([{ promisorId: "keeper", deadline: 300_100n }]);
  expect(later.types).toContain("social.promised");
  // Its word is given: it takes on nothing else until it has gone.
  expect((await ask({ kind: "go", exit: "north" }, "keeper", later.state)).refusal?.[1]).toContain(
    "has promised to go somewhere",
  );
});

function characterScene(records: readonly object[] = facts, map = policy, state = world) {
  const installed = {
    policy: map,
    contentHash: pack.contentHash,
    spaceDefinitions,
    // The glass is wanted, but more than the keeper could lift.
    facts: [...records, { subject: "glass", fact: "mass", value: 900_000 }],
  };
  const holder = { kind: "persona", personaId: "ada" };
  const act = {
    installed,
    policy: map,
    state,
    current: {
      state,
      possessions: [
        ...["ham", "bread", "rope", "rag"].map((objectId) => ({ objectId, holder })),
        { objectId: "lamp", holder: { kind: "character", objectId: "keeper" } },
      ],
    },
    behavior: { policy: behavior },
    request: { authorityDecision: { inputs: { roles: [] } } },
    senses: emptyVisitorSenses,
    spaceId: hall,
    personaId: visitor.personaId,
    eventId: "asked",
  } as never;
  return visitorScene(act, "", { people: [], residents: [], passed: [] })!;
}

it("offers pouring and holding with each perceived item's written name", () => {
  const map = {
    ...policy,
    entities: policy.entities.map((item) => {
      if (item.id === "ham") return { ...item, name: "Flask", article: "yon" };
      if (item.id === "rag") return { ...item, name: "Red Rag", article: "that" };
      if (item.id === "rope") return { ...item, name: "Wick", proper: true as const };
      return item;
    }),
  };
  const scene = characterScene(facts, map, {
    ...world,
    elements: {
      integratedAt: 0n,
      intervalMs: 1000n,
      fire: true,
      fuels: [],
      covered: [],
      water: [],
      spilled: [],
      things: {
        rope: { heat: "burning", wetness: "dry" },
        rag: { heat: "cold", wetness: "dry" },
        ham: { heat: "cold", wetness: "dry", holds: "water", amount: 1 },
      },
    },
  });
  expect(elementsFamily.offers(scene).map(({ says }) => says)).toEqual(
    expect.arrayContaining([
      "pour yon Flask onto the ground",
      "pour yon Flask onto that Red Rag",
      "hold Wick to that Red Rag",
    ]),
  );
});

it("offers tending only with public matter", () => {
  const tools = ["ham", "rope", "rag"];
  const mealsAndCare = (records: readonly object[]) =>
    tendingFamily
      .offers(characterScene(records))
      .filter(({ act }) => act.targetId === "dog" && act.kind !== "show")
      .map(({ says }) => says);
  expect(mealsAndCare(facts)).toEqual([
    "feed bread to dog",
    "feed ham to dog",
    "bind the wound of dog with rag",
    "put dog on rope and lead them",
  ]);
  const hidden = tools.map((subject) => ({ subject, fact: "mass", value: 200, secret: true }));
  expect(mealsAndCare([...facts, ...hidden])).toEqual(["feed bread to dog"]);
  expect(
    mealsAndCare(facts.map((f) => (tools.includes(f.subject) ? { ...f, secret: true } : f))),
  ).toEqual(["feed bread to dog"]);
  expect(
    mealsAndCare([...facts, { subject: "dog", fact: "condition", value: "whole", secret: true }]),
  ).toEqual([]);
  expect(tendingFamily.offers(characterScene([...facts, ...hidden])).map((o) => o.says)).toContain(
    "show ham to dog",
  );
});

it("refuses a declined meal and a stale bandage offer when tried", async () => {
  const offers = tendingFamily.offers(characterScene());
  const meal = offers.find(({ says }) => says === "feed bread to dog")!;
  expect(meal.payload).toMatchObject({ use: "feed", toolId: "bread", targetId: "dog" });
  expect((await live(meal.type, meal.payload)).refusal).toEqual([
    "declined",
    "dog does not eat bread.",
  ]);
  const bandage = offers.find(({ says }) => says === "bind the wound of dog with rag")!;
  const healed = createWorldState({
    ...world,
    entities: world.entities.map((entity) => {
      if (entity.objectId !== "dog") return entity;
      const { useCondition: _wound, ...dog } = entity;
      return dog;
    }),
  });
  expect((await live(bandage.type, bandage.payload, healed)).refusal).toEqual([
    "no-wound",
    "dog has no wound to bind.",
  ]);
});

it("lists for a player's words what a character may be asked or tended with, not what cannot be", () => {
  const scene = characterScene();
  const says = (family: typeof askingFamily | typeof tendingFamily) =>
    family.offers(scene).map((offered) => offered.says);
  expect(says(askingFamily)).toEqual([
    "ask keeper to go north",
    "ask keeper to go up",
    // Not wanted, and not to be parted with: their own no, which asking may hear.
    "ask keeper to take stone",
    "ask keeper to give lamp to you",
  ]);
  // A look does not show what the keeper holds, so no refusal may suggest it.
  const unseen = askingFamily.offers(scene).filter((offered) => offered.unseen);
  expect(unseen.map((offered) => offered.says)).toEqual(["ask keeper to give lamp to you"]);
  expect(says(tendingFamily).filter((said) => /dog/u.test(said) && !/^show/u.test(said))).toEqual([
    "feed bread to dog",
    "feed ham to dog",
    "bind the wound of dog with rag",
    "put dog on rope and lead them",
  ]);
  expect(says(tendingFamily)).toContain("show bread to keeper");
  expect(says(tendingFamily)).not.toContain("bind the wound of keeper with rag");
});

/** The hall with Ada's rope on the dog, and the pack changed by `more`. */
const led = (map: object, holds: object, says: object[] = [], state = world) =>
  live(
    "visitor.move",
    { exit: "north" },
    createWorldState({
      ...state,
      entities: state.entities.map((e) =>
        e.objectId === "dog" ? { ...e, useCondition: { lead: "rope" } } : e,
      ),
    } as never),
    ["rope"],
    { map: { ...policy, ...map }, holds, says: [...facts, ...says] },
  );

it("takes a led animal's load through a door only when it may leave and the way takes it", async () => {
  const { mobility } = policy;
  const north = (way: object) => ({
    spaces: policy.spaces.map((space) => ({
      ...space,
      exits: space.exits.map((exit) => (exit.name === "north" ? { ...exit, way } : exit)),
    })),
  });
  const holds = { stone: "dog" };
  const along = await led({}, holds);
  expect([along.of("dog")?.spaceId, along.of("stone")?.spaceId]).toEqual(["yard", "yard"]);

  const roomOnly = mobility.archetypes.map((kind) =>
    kind.id === "stone-kind" ? { ...kind, mobility: "space" } : kind,
  );
  const kept = { mobility: { ...mobility, archetypes: roomOnly } };
  expect((await led(kept, holds)).refusal?.[0]).toBe("space-only");
  const deny = (scopeId: string) => ({
    mobility: {
      ...mobility,
      bindings: [
        ...mobility.bindings,
        {
          policyId: "stay",
          policyVersion: "1",
          scopeType: "object",
          scopeId,
          rules: { crossSpace: "deny" },
        },
      ],
    },
  });
  expect((await led(deny("stone"), holds)).refusal?.[0]).toBe("policy-denied");
  expect((await led(deny("dog"), {})).refusal?.[0]).toBe("space-only");

  const big = [{ subject: "stone", fact: "size", value: "armful" }];
  expect((await led(north({ width: "tight" }), holds, big)).refusal?.[0]).toBe("too-wide");
  const heavy = [{ subject: "stone", fact: "mass", value: 3000 }];
  expect((await led(north({ bears: 2000 }), holds, heavy)).refusal?.[0]).toBe("too-heavy-for-way");
  expect((await led(north({ bears: 3000 }), holds, heavy)).refusal).toBeUndefined();
});

it("uses food or a bandage up only where the pack lets it be consumed", async () => {
  const map = {
    ...policy,
    stateConditions: ["ham", "rag"].map((entityId) => ({
      entityId,
      state: "consumed",
      dark: true,
      reason: "Not in the light.",
    })),
  };
  for (const [use, toolId] of [
    ["feed", "ham"],
    ["bind", "rag"],
  ]) {
    const payload = { toolId, targetId: "dog", use };
    const refused = await live("visitor.use", payload, world, HELD, { map });
    expect(refused.refusal).toEqual(["state-condition", "Not in the light."]);
  }
});

/** The hall in the rain for four seconds, with a hut the keeper and the dog shelter in. */
const inRain = {
  ...actor,
  meters: actor.meters.map((m) => (m.rain ? { ...m, perInterval: 100 } : m)),
};
const sheltered = (keeper: object, dog: object) =>
  createWorldState({
    ...world,
    simulationTime: 4100n,
    weather: { rainIntensity: 10_000 },
    entities: [
      ...world.entities.map((e) =>
        e.objectId === "keeper"
          ? { ...e, actor: inRain, locationId: "hut", ...keeper }
          : e.objectId === "dog"
            ? { ...e, actor: inRain, locationId: "hut", ...dog }
            : e,
      ),
      thing("hut", { shelter: { rainProtection: 10_000, purposes: ["refuge"] } }),
    ].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)),
  } as never);

it("settles whoever crosses under the shelter they leave, asked or led", async () => {
  const north = { exit: "north" };
  const rules = { rules: behavior };
  const state = sheltered({}, { useCondition: { lead: "rope" } });
  const dry = {
    meters: expect.arrayContaining([expect.objectContaining({ name: "wetness", value: 0 })]),
    integratedAt: 4100n,
  };
  const asked = await live(
    "visitor.ask",
    { characterId: "keeper", action: { kind: "go", ...north } },
    state,
    HELD,
    rules,
  );
  expect(asked.of("keeper")).toMatchObject({ spaceId: "yard", actor: dry });
  const moved = await live("visitor.move", north, state, ["rope"], rules);
  expect(moved.of("dog")).toMatchObject({ spaceId: "yard", actor: dry });
});

/** The world's own schedules, with nobody choosing anew before a promise falls due. */
const idleSchedules = (state: WorldState) => {
  const idle = createWorldState({
    ...state,
    promises: [],
    orders: [],
    simulationTime: 350_000n as never,
  });
  const ids = createDeterministicIdSource({
    commandId: "hall" as never,
    eventIndex: 0,
    randomStream: "hall",
  });
  return createWorldSchedules(idle, { ...pack, policy: behavior } as never, ids);
};

/** Where each is, and what became of the promise, once the world's clock passes its time. */
const kept = async (state: WorldState, map: object = policy, holds = {}) => {
  const schedules = idleSchedules(state);
  const budget = { targetTime: 320_000n, maxInputs: 64, maxEvents: 256 };
  const { types, of } = await live("world.advance", budget, state, [], {
    map,
    schedules,
    holds,
  });
  const told = types.find((type) => type.startsWith("social."));
  return [told, ...["keeper", "rope", "dog", "stone"].map((id) => of(id)?.spaceId)];
};

it("tracks the promised exit when two ways lead to the yard", async () => {
  const map = {
    ...policy,
    spaces: policy.spaces.map((room) =>
      room.id === hall ? { ...room, exits: [...room.exits, { name: "east", to: "yard" }] } : room,
    ),
  };
  const rules = { map, says: [...facts, { subject: hall, fact: "footing", value: "soft" }] };
  const promised = await live(
    "visitor.ask",
    { characterId: "keeper", action: { kind: "go", exit: "east" } },
    with_("keeper", { actor, selectedAction: { kind: "rest" } }),
    [],
    rules,
  );
  expect(promised.answer?.outcome).toBe("later");
  expect(promised.of("keeper")?.spaceId).toBe(hall);
  const walked = await live(
    "world.advance",
    { targetTime: 320_000n, maxInputs: 64, maxEvents: 256 },
    promised.state,
    [],
    rules,
  );
  expect(walked.types).toContain("social.promise-kept");
  expect(walked.of("keeper")?.spaceId).toBe("yard");
  expect(walked.state.footprints).toMatchObject([
    { spaceId: hall, direction: "toward", exit: "east" },
  ]);
});

it("takes what is inside a character along, now or later, and a dog only while it is led", async () => {
  const inside = with_("stone", {
    containment: { kind: "object", capacity: 1, containerId: "keeper" },
  });
  const gone = await ask({ kind: "go", exit: "north" }, "keeper", inside);
  expect(gone.of("stone")?.spaceId).toBe("yard");

  // The keeper has the dog on the rope, and the dog has the stone.
  const holds = { rope: "keeper", stone: "dog" };
  const resting = { actor, selectedAction: { kind: "rest" } };
  const promised = await live(
    "visitor.ask",
    { characterId: "keeper", action: { kind: "go", exit: "north" } },
    createWorldState({
      ...world,
      entities: world.entities.map((e) =>
        e.objectId === "dog"
          ? { ...e, useCondition: { lead: "rope" } }
          : e.objectId === "keeper"
            ? { ...e, ...resting }
            : e,
      ),
    } as never),
    [],
    { holds },
  );
  expect(promised.answer?.outcome).toBe("later");
  const done = "social.promise-kept";
  expect(await kept(promised.state)).toEqual([done, "yard", "yard", "yard", "yard"]);
  // Where characters want things the world's clock knows who holds what, and still lets them go.
  expect(await kept(promised.state, policy, holds)).toEqual([done, "yard", "yard", "yard", "yard"]);
  // Someone who stays has chosen to go to what would leave, to look at it or because they believe
  // something is there: the keeper cannot go now, and a promise to go is let lapse.
  const going = (choice: object) => (state: WorldState) =>
    createWorldState({
      ...state,
      entities: [...state.entities, thing("watcher", { actor, selectedAction: choice })],
    } as never);
  const seeks = { kind: "look-for", thingId: "ham", beliefRef: "belief:1" };
  const emptyHanded = await live(
    "visitor.ask",
    { characterId: "keeper", action: { kind: "go", exit: "north" } },
    going({ ...seeks, targetObjectId: "keeper" })(world),
    [],
    { holds: { lamp: "dog" } },
  );
  expect(emptyHanded.refusal).toEqual(["declined", "keeper cannot go there now."]);
  for (const watched of [
    going({ kind: "inspect", habit: true, words: "Inspecting the rope", targetObjectId: "rope" }),
    going({ ...seeks, targetObjectId: "rope" }),
  ])
    expect(await kept(watched(promised.state))).toEqual([
      "social.promise-expired",
      ...[hall, hall, hall, hall],
    ]);
  const loose = await live(
    "visitor.use",
    { toolId: "rope", targetId: "dog", use: "unlead" },
    promised.state,
    [],
    { holds },
  );
  expect(loose.refusal).toBeUndefined();
  expect(await kept(loose.state)).toEqual([done, "yard", "yard", hall, hall]);
});

it("breaks a promise that would take what nobody judged, or leave what holds its promisor", async () => {
  const kinds = [
    ...policy.mobility.archetypes.filter(({ id }) => id !== "stone-kind"),
    { id: "stone-kind", mobility: "space" },
    { id: "keeper-kind", mobility: "world" },
  ];
  const map = { ...policy, mobility: { ...policy.mobility, archetypes: kinds } };
  const holds = { rope: "keeper" };
  const resting = { actor, selectedAction: { kind: "rest" } };
  const promised = (stone: object, map: object) =>
    live(
      "visitor.ask",
      { characterId: "keeper", action: { kind: "go", exit: "north" } },
      createWorldState({
        ...world,
        entities: world.entities.map((e) => ({
          ...e,
          ...{ keeper: resting, dog: { useCondition: { lead: "rope" } }, stone }[
            e.objectId as string
          ],
        })),
      } as never),
      [],
      { map, holds },
    );
  // What was inside when it was promised goes; what is put in later was never judged.
  const inside = { containment: { kind: "object", capacity: 1, containerId: "keeper" } };
  const along = ["social.promise-kept", "yard", "yard", "yard", "yard"];
  expect(await kept((await promised(inside, policy)).state)).toEqual(along);
  const { state } = await promised({}, map);
  const put = async (objectId: string, containerId: string) => {
    const done = await live("containment.put", { objectId, containerId }, state, [], {
      map,
      schedules: idleSchedules(state),
    });
    expect([done.refusal, done.types]).toEqual([undefined, ["containment.put"]]);
    return done.state;
  };
  const stays = ["social.promise-expired", hall, hall, hall, hall];
  expect(await kept(await put("stone", "keeper"), map)).toEqual(stays);

  const freed = await live(
    "visitor.use",
    { toolId: "rope", targetId: "dog", use: "unlead" },
    await put("keeper", "dog"),
    [],
    { map, holds },
  );
  expect(freed.refusal).toBeUndefined();
  expect(await kept(freed.state, map)).toEqual(stays);
});

it("leads no animal out of what stays", async () => {
  const crated = with_("dog", {
    containment: { kind: "object", capacity: 1, containerId: "lamp" },
  });
  expect((await led({}, {}, [], crated)).refusal?.[0]).toBe("invalid-crossing");
});

it("never names a led animal the visitor has not found", async () => {
  const hidden = (way: object) => ({
    entities: policy.entities.map((e) => (e.id === "dog" ? { ...e, discoverBy: "listen" } : e)),
    spaces: policy.spaces.map((space) => ({
      ...space,
      exits: space.exits.map((exit) => (exit.name === "north" ? { ...exit, way } : exit)),
    })),
  });
  const big = [{ subject: "stone", fact: "size", value: "armful" }];
  expect((await led(hidden({ width: "tight" }), { stone: "dog" }, big)).refusal).toEqual([
    "too-wide",
    "What you lead cannot take north with what they carry. You could let go of the lead.",
  ]);
  const climb = await led(hidden({ climb: true }), {});
  expect(climb.refusal?.[0]).toBe("will-not-climb");
  expect(climb.refusal?.[1]).toMatch(/^What you lead has no hands to climb north with\./);
});

/** The world with the keeper, or whoever `among` names, talking with each until then. */
const talking = (among: Record<string, bigint>, state: WorldState = world, actorId = "keeper") =>
  createWorldState({
    ...state,
    exchanges: Object.entries(among)
      .sort()
      .map(([personaId, until]) => ({ actorId, personaId, until })),
  } as never);

it("finishes a talk before it goes as asked or promised, or tells its player why it is broken off", async () => {
  const north = { kind: "go", exit: "north" };
  // The asker sends it away from their own talk.
  const sent = await ask(north, "keeper", talking({ ada: 9_000n }));
  expect([sent.answer?.outcome, sent.of("keeper")?.spaceId]).toEqual(["done", "yard"]);
  expect(sent.ended).toEqual([["keeper", "ada", "player"]]);
  expect(sent.state.exchanges).toBeUndefined();

  // It finishes with anyone else first, and goes when that would lapse.
  const later = await ask(north, "keeper", talking({ ada: 9_000n, bo: 310_000n }));
  expect(later.answer).toMatchObject({
    outcome: "later",
    reason: "keeper is talking with someone, and will go after that.",
    at: "310000",
  });
  expect(later.ended).toEqual([]);
  // Still talking then, it keeps its word and says so.
  const still = talking({ bo: 400_000n }, later.state);
  const budget = { targetTime: 320_000n, maxInputs: 64, maxEvents: 256 };
  const left = await live("world.advance", budget, still, [], { schedules: idleSchedules(still) });
  expect(left.of("keeper")?.spaceId).toBe("yard");
  expect(left.ended).toEqual([["keeper", "bo", "character", "I promised to go."]]);
  // Nobody said another word: the talk has lapsed by then, and there is no one to tell.
  const quiet = await live("world.advance", budget, later.state, [], {
    schedules: idleSchedules(later.state),
  });
  expect(quiet.refusal).toBeUndefined();
  expect([quiet.of("keeper")?.spaceId, quiet.ended]).toEqual(["yard", []]);
});

it("keeps a talk open five minutes of the player's time, or the world's where it moves with play", async () => {
  const pace = { running: true, simulationMillisecondsPerWallMillisecond: 60 };
  const until = async (clock: object) => {
    const said = await live("visitor.say", { text: "Hello.", actorId: "keeper" }, world, HELD, {
      clock,
    });
    expect(said.types).not.toContain("ClockPolicyChanged");
    return said.state.exchanges?.map((one) => one.until - world.simulationTime);
  };
  expect(await until({ ...pace, time: "own" })).toEqual([18_000_000n]);
  expect(await until({ ...pace, time: "play" })).toEqual([300_000n]);
});

it("tells whoever talks with a led animal that it is led away", async () => {
  const onLead = with_("dog", { useCondition: { lead: "rope" } });
  const state = talking({ ada: 9_000n, bo: 9_000n }, onLead, "dog");
  const moved = await live("visitor.move", { exit: "north" }, state, ["rope"]);
  expect(moved.of("dog")?.spaceId).toBe("yard");
  expect(moved.ended).toEqual([
    ["dog", "ada", "player"],
    ["dog", "bo", "character", "I am being led away."],
  ]);
  expect(moved.state.exchanges).toBeUndefined();
});

const photo = broughtObjectId("12345678-1234-1234-1234-123456789abc");
const shard = "cup.shard" as ObjectId;
const cargo = createWorldState({
  ...world,
  entities: [
    ...world.entities,
    thing(photo, { archetypeId: BROUGHT_ARCHETYPES.photo }),
    thing(shard, {
      archetypeId: PIECE_ARCHETYPE,
      physics: { mass: 10, material: "glass", shape: "box", movable: true, breakable: true },
      damage: {
        cause: "fall",
        piece: {
          from: "cup",
          name: "shard",
          description: "A glass shard.",
          heap: false,
          depth: 1,
          secret: [],
        },
      },
    }),
  ].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)),
} as never);
const cargoMap = (fixed?: string) =>
  withDamage(
    {
      ...policy,
      brought: [
        broughtItem(undefined, { objectId: photo, mediaKind: "photo", mediaId: "picture" }),
      ],
      mobility: {
        ...policy.mobility,
        archetypes: [
          ...policy.mobility.archetypes,
          ...(fixed ? [{ id: fixed, mobility: "anchored" }] : []),
        ],
      },
    } as unknown as VisitorMap,
    cargo,
  );

it.each([photo, shard])("cargo mobility lets the keeper leave with %s", async (id) => {
  const gone = await live("character.go", { toSpaceId: "yard", reason: "The bell." }, cargo, [], {
    by: "keeper",
    holds: { [id]: "keeper" },
    map: cargoMap(),
  });
  expect(gone.refusal).toBeUndefined();
  expect([gone.of("keeper")?.spaceId, gone.of(id)?.spaceId]).toEqual(["yard", "yard"]);
});

it("cargo mobility keeps a fixed piece in the hall even with a portable photo", async () => {
  const map = cargoMap("clockgrove.piece");
  const together = (map: VisitorMap) =>
    live("character.go", { toSpaceId: "yard", reason: "The bell." }, cargo, [], {
      by: "keeper",
      holds: { [photo]: "keeper", [shard]: "keeper" },
      map,
    });
  expect((await together(cargoMap())).of(shard)?.spaceId).toBe("yard");
  const stayed = await together(map);
  expect(stayed.refusal?.[0]).toBe("precondition-failed");
  expect(stayed.state.entities.find(({ objectId }) => objectId === shard)?.spaceId).toBe("hall");
});

it("cargo mobility offers the loose photo for pickup and leaves the fixed piece out", () => {
  const map = cargoMap("clockgrove.piece");
  const request = fixtureRequest(
    { ...FIXTURE_SCOPE, ...visitor, spaceId: hall } as never,
    "choices",
    [],
  );
  const person = { callerKind: "person", authentication: { method: "issuer-token" } };
  const identity = { ...visitor, worldMembershipId: "member" };
  const offered: unknown[] = [];
  const { ready } = visitorChoices(
    [
      {
        ...request,
        authorization: { ...request.authorization, ...person },
        authorityDecision: {
          ...request.authorityDecision,
          inputs: {
            ...request.authorityDecision.inputs,
            ...person,
            ...identity,
            grants: ["runtime:world-command"],
          },
        },
        command: {
          ...request.command,
          attribution: {
            ...request.command.attribution,
            ...identity,
            effectiveActorId: visitor.personaId,
          },
        },
      },
      {
        document: { state: cargo, randomState: RANDOM, schedules: idleSchedules(cargo) },
        visitorAnchor: hall,
        holdings: { possessions: [], presentPersonas: [] },
        revision: cargo.revision,
        coveredHeadSequence: 0n,
        schedules: [],
        packContentHash: pack.contentHash,
      },
      { policy: map, contentHash: pack.contentHash, spaceDefinitions, facts },
      { ...pack, policy: behavior },
    ] as never,
    {
      people: [],
      extra: [],
      shown: new Map([photo, shard].map((id) => [id, { id }])),
      available: ({ act }) => {
        if (act.kind !== "pickup") return false;
        offered.push(act);
        return true;
      },
    },
  );
  const pickup = { kind: "pickup", objectId: photo };
  expect(offered).toEqual([pickup]);
  expect(ready.map(({ act }) => act)).toEqual([pickup]);
});

it("sends a character by its own rule with what it holds and leads, unless it is led, promised or sent", async () => {
  const holds = { rope: "keeper", stone: "dog" };
  const goes = (toSpaceId: string, state: WorldState, by = "keeper", map: object = policy) =>
    live("character.go", { toSpaceId, reason: "The bell." }, state, [], {
      by,
      holds,
      map,
      schedules: idleSchedules(state),
    });
  const onLead = with_("dog", { useCondition: { lead: "rope" } });
  const state = talking({ bo: 9_000n }, onLead);
  const gone = await goes("yard", state);
  expect(gone.refusal).toBeUndefined();
  expect(["keeper", "lamp", "rope", "dog", "stone"].map((id) => gone.of(id)?.spaceId)).toEqual(
    Array(5).fill("yard"),
  );
  expect(gone.ended).toEqual([["keeper", "bo", "character", "The bell."]]);
  // The dog climbs no ladder, however it is taken there, and never leaves a room that keeps it.
  expect((await goes("loft", state)).refusal?.[0]).toBe("precondition-failed");
  expect((await goes("loft", world)).of("keeper")?.spaceId).toBe("loft");
  const kinds = [...policy.mobility.archetypes, { id: "dog-kind", mobility: "space" }];
  const kept = { ...policy, mobility: { ...policy.mobility, archetypes: kinds } };
  expect((await goes("yard", state, "keeper", kept)).refusal?.[0]).toBe("precondition-failed");
  // Nor does it go with what the pack lets nobody take out: held by it or by the dog, or from the room.
  const { mobility } = policy;
  const deny = (scopeType: string, scopeId: string) => {
    const stay = { policyId: "stay", policyVersion: "1", rules: { crossSpace: "deny" } };
    const bindings = [...mobility.bindings, { ...stay, scopeType, scopeId }];
    return { ...policy, mobility: { ...mobility, bindings } };
  };
  for (const map of [
    deny("object", "lamp"),
    deny("object", "stone"),
    deny("archetype", "lamp-kind"),
    deny("space", hall),
  ]) {
    const stayed = await goes("yard", state, "keeper", map);
    expect([stayed.refusal?.[0], stayed.of("keeper")?.spaceId]).toEqual([
      "precondition-failed",
      undefined,
    ]);
  }
  expect((await goes("yard", state, "keeper", deny("object", "ham"))).refusal).toBeUndefined();
  // A ceiling holds what is inside it too, though the pack tells visitors of no such thing.
  const inside = with_("rag", {
    containment: { kind: "object", capacity: 1, containerId: "keeper" },
  });
  const ragged = (ceiling?: string) => ({
    ...policy,
    entities: policy.entities.filter(({ id }) => id !== "rag"),
    mobility: {
      ...mobility,
      archetypes: [
        ...mobility.archetypes.filter(({ id }) => id !== "rag-kind"),
        ...(ceiling ? [{ id: "rag-kind", mobility: ceiling }] : []),
      ],
    },
  });
  for (const ceiling of ["space", "anchored"])
    expect((await goes("yard", inside, "keeper", ragged(ceiling))).refusal?.[0]).toBe(
      "precondition-failed",
    );
  for (const ceiling of ["world", undefined])
    expect((await goes("yard", inside, "keeper", ragged(ceiling))).of("rag")?.spaceId).toBe("yard");

  expect((await goes("yard", onLead, "dog")).refusal?.[0]).toBe("precondition-failed");
  const promised = await ask({ kind: "go", exit: "north" }, "keeper", state);
  expect(promised.answer?.outcome).toBe("later");
  expect((await goes("loft", promised.state)).refusal?.[0]).toBe("precondition-failed");
  const order = { characterId: "keeper", place: "yard", word: "return" };
  const task = { kind: "find", objectId: "ham" };
  const sent = await live("visitor.order", { ...order, task }, world, []);
  expect(sent.answer?.outcome).toBe("sent");
  expect((await goes("loft", sent.state)).refusal?.[0]).toBe("precondition-failed");
});

it("feeds, gives and asks for what comes in amounts by whole units, and a no divides nothing", async () => {
  const kind = { mass: 5, splits: true, archetypeId: "glass-kind@1" };
  const amounts = {
    schemaVersion: 1,
    kinds: [
      { ...kind, kind: "ham", one: "ham", many: "hams", food: "meat", feeds: 3000 },
      { ...kind, kind: "bead", one: "bead", many: "beads", archetypeId: "stone-kind@1" },
    ],
  };
  const counts: Record<string, [string, number]> = {
    ham: ["ham", 3],
    glass: ["ham", 4],
    stone: ["bead", 9],
    rope: ["bead", 2],
  };
  const settings = {
    capacity: 3,
    lightNotices: { lowAt: 3, low: "Low", out: "Empty" },
    lowReported: true,
  };
  const stocked = createWorldState({
    ...world,
    entities: world.entities.map((e) => {
      const [name, quantity] = counts[e.objectId] ?? [];
      return name
        ? { ...e, resource: { kind: name, quantity, ...(e.objectId === "ham" && settings) } }
        : e;
    }),
  } as never);
  const act = (type: string, payload: object, state = stocked, carries = HELD, map = policy) =>
    live(type, payload, state, carries, { map, rules: { ...behavior, amounts } });
  const count = (state: WorldState, name: string) =>
    state.entities.flatMap(({ resource }) => (resource?.kind === name ? [resource.quantity] : []));

  // One of three is eaten, and the rest are whole.
  const feed = { toolId: "ham", targetId: "dog", use: "feed" };
  const fed = await act("visitor.use", feed);
  expect(fed.of("dog")?.actor?.meters.find((m) => m.name === "hunger")?.value).toBe(2000);
  expect(fed.of("ham")?.resource).toEqual({ kind: "ham", quantity: 2, ...settings });
  expect(fed.of("ham")?.useCondition).toBeUndefined();
  const refilled = await act(
    "visitor.commons",
    {
      action: { kind: "amount-join", objectId: "glass", withObjectId: "ham" },
    },
    fed.state,
    ["ham", "glass"],
  );
  expect(refilled.refusal).toBeUndefined();
  expect(refilled.of("ham")?.resource).toEqual({
    kind: "ham",
    quantity: 3,
    capacity: 3,
    lightNotices: settings.lightNotices,
  });
  expect(refilled.of("glass")?.resource?.quantity).toBe(3);

  // A part has no facts of its own, and is the food its kind is.
  const divide = { action: { kind: "amount-divide", objectId: "ham", quantity: 1 } };
  const divided = await act("visitor.commons", divide, stocked, ["ham"]);
  expect(divided.refusal).toBeUndefined();
  const part = divided.state.entities.find(({ made }) => made)!.objectId;
  const last = await act("visitor.use", { ...feed, toolId: part }, divided.state, ["ham", part]);
  expect(last.of("dog")?.actor?.meters.find((m) => m.name === "hunger")?.value).toBe(2000);
  // The last one is gone from the count, so nothing is left to eat again.
  expect(last.of(part)).toMatchObject({
    resource: { kind: "ham", quantity: 0 },
    useCondition: { consumed: true },
  });
  // What was eaten goes in with nothing, nor anything in with it.
  for (const [objectId, withObjectId] of [
    [part, "ham"],
    ["ham", part],
  ]) {
    const join = { action: { kind: "amount-join", objectId, withObjectId } };
    const joined = await act("visitor.commons", join, last.state, ["ham", part]);
    expect(joined.refusal?.[0]).toBe("not-possible");
  }

  // The part is a new thing: whoever wants its kind of thing takes it, and the rest stays in hand.
  const some = (wants: string, state = stocked) => {
    const entities = policy.entities.map((entity) =>
      entity.id === "keeper" ? { ...entity, manner: { wants: [wants] } } : entity,
    );
    const action = { kind: "amount-give", objectId: "glass", quantity: 1, to: "keeper" };
    const map = { ...policy, entities } as typeof policy;
    return act("visitor.commons", { action }, state, HELD, map);
  };
  const unwanted = await some("stone-kind");
  expect(unwanted.refusal).toEqual(["gift-refused", "keeper does not want one ham."]);
  expect(unwanted.state).toBe(stocked);
  const wanted = await some("glass-kind");
  expect(wanted.refusal).toBeUndefined();
  expect(count(wanted.state, "ham")).toEqual([1, 3, 3]);

  const debtor = { kind: "persona", personaId: visitor.personaId } as const;
  const creditor = { kind: "character", objectId: "keeper" as ObjectId } as const;
  const at = stocked.simulationTime;
  const offered = offerDelivery(
    [],
    {
      deliveryId: "ration",
      debtor,
      creditor,
      give: { kind: "ham", quantity: 3 },
      storeId: "ham",
      deadline: 1000000n as typeof at,
    },
    debtor,
    at,
  )!;
  const deliveries = answerDelivery(offered, "ration", creditor, "accept", at)!;
  const owing = createWorldState({ ...stocked, deliveries });
  expect((await some("stone-kind", owing)).state.deliveries).toEqual(deliveries);
  expect((await some("glass-kind", owing)).state.deliveries).toMatchObject([{ remaining: 2 }]);
  const looseStock = await act(
    "visitor.commons",
    { action: { kind: "amount-join", objectId: "glass", withObjectId: "ham" } },
    createWorldState({ ...fed.state, deliveries }),
    ["ham"],
  );
  expect(looseStock.refusal).toBeUndefined();
  expect(looseStock.state.deliveries).toEqual(deliveries);
  const topped = await act(
    "visitor.commons",
    { action: { kind: "amount-join", objectId: "glass", withObjectId: "ham" } },
    createWorldState({ ...fed.state, deliveries }),
    ["ham", "glass"],
  );
  expect(topped.state.deliveries).toMatchObject([{ remaining: 2 }]);

  // Asked to take them, the keeper takes them all.
  const loose = HELD.filter((id) => id !== "glass");
  const take = { characterId: "keeper", action: { kind: "take", objectId: "glass" } };
  const taken = await act("visitor.ask", take, stocked, loose);
  expect(taken.answer?.outcome).toBe("done");
  expect(count(taken.state, "ham")).toEqual(count(stocked, "ham"));

  // What a character holds goes along when its own rule sends it, as heavy as its units are.
  const goes = (bears: number, state: WorldState, holds: object) => {
    const spaces = policy.spaces.map((space) => ({
      ...space,
      exits: space.exits.map((exit) => (exit.to === "yard" ? { ...exit, way: { bears } } : exit)),
    }));
    return live("character.go", { toSpaceId: "yard", reason: "The bell." }, state, [], {
      by: "keeper",
      holds,
      map: { ...policy, spaces },
      rules: { ...behavior, amounts },
    });
  };
  const heaps = { glass: "keeper", [part]: "keeper" };
  const gone = await goes(25, divided.state, heaps);
  expect(gone.refusal).toBeUndefined();
  expect([gone.of("glass"), gone.of(part)]).toMatchObject([
    { spaceId: "yard", resource: { quantity: 4 } },
    { spaceId: "yard", resource: { quantity: 1 } },
  ]);
  expect((await goes(24, divided.state, heaps)).refusal?.[0]).toBe("precondition-failed");

  // A lead is one thing: an amount can go into another, with whoever is on it.
  const lead = await act("visitor.use", { toolId: "rope", targetId: "dog", use: "lead" });
  expect(lead.refusal?.[0]).toBe("tool-unsupported");
});

it("opens a spoken fastening for visitors and residents while preserving who hears the words", async () => {
  const lock = { kind: "lock", fastened: true, withstands: 20, word: "Silver morning" };
  const map = {
    ...policy,
    fastenings: [
      { ...lock, id: "gate", on: { spaceId: "yard", exit: "south" } },
      { ...lock, id: "lid", on: { entityId: "glass" }, allowWhisper: true },
    ],
  };
  const text = "  SILVER   Morning ";
  const act = (type: string, body: object, by = "ada") =>
    live(type, body, world, HELD, { map, by });
  for (const wrong of ["Silver", "Silver morning!", "a Silver morning", "Silvermorning"])
    expect((await act("visitor.say", { text: wrong })).state.fastenings).toBeUndefined();
  expect((await act("visitor.emote", { text })).state.fastenings).toBeUndefined();
  const said = await act("visitor.say", { text });
  expect(said.speech).toEqual({ kind: "say", text, spaceId: hall, witnesses: ["keeper"] });
  const open = { gate: "open", lid: "open" };
  expect(said.state.fastenings?.latches).toEqual(open);
  const away = with_("glass", {
    spaceId: "yard",
    pose: { frameId: "yard-floor", frameVersion: 1, coordinates: [0n, 0n] },
  });
  const here = await live("visitor.say", { text }, away, [], { map });
  expect(here.state.fastenings?.latches).toEqual({ gate: "open" });
  const blocked = await act("visitor.move", { exit: "north" });
  expect(blocked.refusal?.[0]).toBe("fastened");
  expect(blocked.refusal?.[1]?.toLowerCase()).not.toContain("silver");
  const quiet = await act("visitor.whisper", {
    text,
    recipient: { kind: "character", characterId: "keeper" },
  });
  expect(quiet.speech).toMatchObject({
    kind: "whisper",
    text,
    witnesses: [],
    recipientActorId: "keeper",
  });
  expect(quiet.state.fastenings?.latches).toEqual({ lid: "open" });
  const reply = await act("visitor.answer", { text, actorId: "keeper" });
  expect(reply.speech).toMatchObject({ kind: "say", text, speakerActorId: "keeper" });
  expect(reply.state.fastenings?.latches).toEqual(open);
  const call = await act("character.call", { text: "silver morning" }, "keeper");
  expect(call.types).toEqual(["character.called", "fastenings.opened"]);
  expect(call.state.fastenings?.latches).toEqual(open);
});

it("offers reading before and after learning and offers every try on lit ways in darkness", async () => {
  const map = { ...policy, knowHow: [{ id: "knots", name: "knots", readIn: ["rope"] }] };
  function sceneFor(policy: object, state = world) {
    const act = {
      policy,
      installed: { policy, facts, spaceDefinitions },
      state,
      current: {
        state,
        possessions: HELD.map((objectId) => ({
          objectId,
          holder: { kind: "persona", personaId: visitor.personaId },
        })),
      },
      behavior: { policy: behavior },
      senses: emptyVisitorSenses,
      spaceId: hall,
      personaId: visitor.personaId,
    } as never;
    return visitorScene(act, "", { people: [], residents: [], passed: [] })!;
  }
  const ways = {
    ...map,
    spaces: map.spaces.map((room) => ({
      ...room,
      exits: room.exits.map((exit) =>
        exit.name === "north"
          ? { ...exit, destinationLesson: "knots" }
          : { ...exit, showsDestination: true },
      ),
    })),
  };
  expect(sceneFor(ways).exits).toEqual([
    { name: "north", description: "a way out" },
    { name: "up", description: "to loft" },
  ]);
  const read = (objectId: string) => ({ kind: "read", objectId });
  const offers = (state: WorldState) =>
    knowingFamily.offers(sceneFor(map, state)).map((o) => o.act);
  const expected = expect.arrayContaining([read("rope"), read("rag")]);
  expect(offers(world)).toEqual(expected);
  const inscription = sceneFor({
    ...policy,
    facts: [
      ...facts,
      { subject: "rope", fact: "script", value: "runes" },
      { subject: "rope", fact: "writing", value: "A knot" },
    ],
  });
  expect(knowingFamily.offers(inscription).map((o) => o.act)).toEqual(expected);
  const tryRead = (objectId: string, state = world) =>
    live("visitor.commons", { action: read(objectId) }, state, HELD, { map });
  expect((await tryRead("rag")).refusal?.[0]).toBe("nothing-to-learn");
  const learned = await tryRead("rope");
  expect(learned.types).toContain("person.learned");
  expect(offers(learned.state)).toEqual(expected);
  expect(sceneFor(ways, learned.state).exits[0]).toEqual({ name: "north", description: "to yard" });
  expect((await tryRead("rope", learned.state)).refusal?.[0]).toBe("already-known");
  const dark = {
    ...map,
    spaces: policy.spaces.map((room) => ({
      ...room,
      dark: true,
      exits: room.exits.map((exit) => ({ ...exit, lit: true })),
    })),
    fastenings: [
      {
        id: "gate",
        kind: "lock",
        on: { spaceId: hall, exit: "north" },
        fastened: true,
        withstands: 20,
      },
    ],
  };
  const scene = sceneFor(dark);
  expect(knowingFamily.offers(scene)).toEqual([]);
  const acts = fasteningFamily.offers(scene).map((o) => o.act);
  for (const target of ["north", "up", "rope"])
    expect(acts).toEqual(
      expect.arrayContaining(["fasten", "unfasten", "force"].map((kind) => ({ kind, target }))),
    );
});

it("lets the keeper use a hidden tool received by trade or gift without borrowing the asker's discoveries", async () => {
  const map = {
    ...policy,
    entities: policy.entities.map((e) =>
      e.id === "glass"
        ? { ...e, discoverBy: "touch", toolUses: ["strike"] }
        : e.id === "keeper"
          ? { ...e, manner: { wants: ["glass"], heeds: ["use"] } }
          : e.id === "stone"
            ? { ...e, targetUses: ["strike"], visitorUses: ["strike"] }
            : e,
    ),
  };
  const physical = createWorldState({
    ...world,
    entities: world.entities.map((e) =>
      ["glass", "stone"].includes(e.objectId)
        ? {
            ...e,
            physics: { mass: 100, movable: true, material: "oak", shape: "box", breakable: false },
          }
        : e,
    ),
  });
  const objectId = "glass" as ObjectId;
  const to = { kind: "character", objectId: "keeper" } as const;
  const given = await live(
    "visitor.mobility",
    { action: { kind: "give", objectId: "glass", recipient: to } },
    recordDiscovery(physical, physical.visitors![0]!, objectId),
    ["glass"],
    { map },
  );
  expect(given.refusal).toBeUndefined();
  const traded = applyTradeMoves(physical, {
    changes: [],
    hands: [
      { objectId, to: { ...to, objectId: "keeper" as ObjectId } },
      { objectId: "lamp" as ObjectId, to: { kind: "persona", personaId: visitor.personaId } },
    ],
  });
  const strike = async (state: WorldState, rules = map) => {
    const used = await live(
      "visitor.ask",
      {
        characterId: "keeper",
        action: { kind: "use", toolId: "glass", targetId: "stone", use: "strike" },
      },
      state,
      [],
      { map: rules, holds: { glass: "keeper" } },
    );
    expect(used.answer?.outcome ?? used.refusal).toEqual("done");
    expect(used.of("stone")?.useCondition?.mark).toBe(1);
    return used;
  };
  await strike(given.state);
  await strike(traded);

  // The asker can also point out an initially held tool or a hidden target for this act.
  const found = recordDiscovery(physical, physical.visitors![0]!, objectId);
  const initial = await strike(found);
  expect(initial.of("glass")?.carriage?.residents).toBeUndefined();
  const pointed = await strike(recordDiscovery(traded, traded.visitors![0]!, "stone" as ObjectId), {
    ...map,
    entities: map.entities.map((e) => (e.id === "stone" ? { ...e, discoverBy: "touch" } : e)),
  });
  expect(pointed.of("stone")?.carriage?.residents).toBeUndefined();
});

it("agrees on delivery with a second yes, pays at once and releases by the creditor's word", async () => {
  const debtor = { kind: "character", objectId: "keeper" as ObjectId } as const;
  const creditor = { kind: "persona", personaId: visitor.personaId } as const;
  const action = {
    kind: "delivery-offer",
    role: "creditor",
    other: debtor,
    promised: { objectId: "lamp" },
    storeId: "stone",
    deadline: "1000000",
    inReturn: { objectId: "glass" },
  };
  const send = (action: object, state: WorldState) => live("visitor.commons", { action }, state);
  const held = with_("glass", { heldBy: creditor });
  const player = { personaId: "ben" as WorldPersonaId, principalId: "guest" as PrincipalId };
  const both = createWorldState({
    ...held,
    visitors: [
      { ...held.visitors![0]!, ...player, worldMembershipId: "guest-member" },
      ...held.visitors!,
    ],
  } as never);
  const ben = { kind: "persona", personaId: player.personaId } as const;
  const proposed = await send({ ...action, other: ben }, both);
  expect(proposed.refusal).toBeUndefined();
  expect(proposed.state.deliveries).toMatchObject([
    { debtor: ben, creditor, offeredBy: "creditor", remaining: 1 },
  ]);
  expect(proposed.state.deliveries![0]?.acceptedAt).toBeUndefined();
  expect(proposed.of("glass")?.heldBy).toEqual(creditor);
  const deliveryId = proposed.state.deliveries![0]!.deliveryId;
  const yes = { kind: "delivery-accept", deliveryId };
  expect((await send(yes, proposed.state)).refusal).toBeDefined();
  const {
    offeredAt: _at,
    offeredBy: _by,
    remaining: _remaining,
    nextAt: _next,
    ...terms
  } = proposed.state.deliveries![0]!;
  const deliveries = offerDelivery([], { ...terms, debtor }, debtor, world.simulationTime)!;
  const short = await send(yes, createWorldState({ ...world, deliveries }));
  expect(short.refusal).toBeDefined();
  expect(short.state.deliveries).toEqual(deliveries);
  const agreed = await send(yes, createWorldState({ ...held, deliveries }));
  expect(agreed.refusal).toBeUndefined();
  expect(agreed.of("glass")?.heldBy).toEqual(debtor);
  expect(agreed.state.deliveries).toMatchObject([
    { acceptedAt: 100n, deadline: 1000000n, remaining: 1 },
  ]);
  const released = await send({ kind: "delivery-release", deliveryId }, agreed.state);
  expect(released.refusal).toBeUndefined();
  expect(released.state.deliveries).toBeUndefined();
  expect(released.of("glass")?.heldBy).toEqual(debtor);

  const accepted = await live("visitor.commons", { action: yes }, proposed.state, [], { player });
  expect(accepted.refusal).toBeUndefined();
  expect(accepted.of("glass")?.heldBy).toEqual(ben);
  expect(accepted.state.deliveries).toMatchObject([
    { debtor: ben, creditor, storeId: "stone", acceptedAt: 100n },
  ]);
});

it("answers delivery only on the resident's terms and at their trust threshold", async () => {
  const keeper = { kind: "character", objectId: "keeper" } as const;
  const player = { kind: "persona", personaId: visitor.personaId } as const;
  const terms = { promised: { objectId: "glass" }, inReturn: { objectId: "lamp" } };
  const action = {
    kind: "delivery-offer",
    role: "debtor",
    other: keeper,
    ...terms,
    deadline: "1000100",
  };
  const rule = {
    actorId: "keeper",
    role: "creditor",
    ...terms,
    minTrust: 6500,
    maxTermMs: 1000000,
  };
  const held = createWorldState({ ...with_("lamp", { heldBy: keeper }), trades: [] });
  const send = (offer: object, rows: object[], trust = 6500) => {
    const trading = { schemaVersion: 1, deliveryRules: rows };
    validateTradingPolicy(trading);
    return live("visitor.commons", { action: offer }, held, HELD, {
      trust,
      rules: { ...behavior, trading },
    });
  };
  for (const result of [
    await send(action, []),
    await send(action, [rule], 6499),
    await send({ ...action, deadline: "1000101" }, [rule]),
    await send({ ...action, promised: { objectId: "ham" } }, [rule]),
    await send({ ...action, storeId: "stone" }, [rule]),
    await send({ ...action, inReturn: { objectId: "stone" } }, [rule]),
  ]) {
    expect(result.refusal).toBeDefined();
    expect(result.state.deliveries).toBeUndefined();
    expect(result.state.entities.find((e) => e.objectId === "lamp")?.heldBy).toEqual(keeper);
  }
  const yes = await send(action, [rule]);
  expect(yes.refusal).toBeUndefined();
  expect(yes.state.deliveries).toMatchObject([
    { debtor: player, creditor: keeper, acceptedAt: 100n, remaining: 1 },
  ]);
  expect(yes.of("lamp")?.heldBy).toEqual(player);
  const owes = await send(
    {
      kind: action.kind,
      deadline: action.deadline,
      other: keeper,
      promised: terms.promised,
      role: "creditor",
    },
    [
      {
        actorId: "keeper",
        role: "debtor",
        promised: terms.promised,
        minTrust: 6500,
        maxTermMs: 1000000,
      },
    ],
  );
  expect(owes.refusal).toBeUndefined();
  expect(owes.state.deliveries).toMatchObject([
    { debtor: keeper, creditor: player, acceptedAt: 100n },
  ]);
});

it("checks the player's roles when a resident accepts a delivery with payment", async () => {
  const keeper = { kind: "character", objectId: "keeper" } as const;
  const terms = { promised: { objectId: "lamp" }, inReturn: { objectId: "glass" } };
  const action = {
    kind: "delivery-offer",
    role: "creditor",
    other: keeper,
    ...terms,
    deadline: "1000100",
  };
  const rule = { actorId: "keeper", role: "debtor", ...terms, minTrust: 6500, maxTermMs: 1000000 };
  const held = createWorldState({
    ...with_("glass", { heldBy: { kind: "persona", personaId: visitor.personaId } }),
    trades: [],
  });
  const { mobility } = policy;
  const deny = {
    policyId: "no-gifts",
    policyVersion: "1",
    scopeType: "role",
    scopeId: "guest",
    rules: { give: "deny" },
  };
  const send = (roles: string[]) =>
    live("visitor.commons", { action }, held, HELD, {
      roles,
      trust: 6500,
      rules: { ...behavior, trading: { schemaVersion: 1, deliveryRules: [rule] } },
      map: { ...policy, mobility: { ...mobility, bindings: [...mobility.bindings, deny] } },
    });
  const allowed = await send([]);
  expect(allowed.refusal).toBeUndefined();
  expect(allowed.of("glass")?.heldBy).toEqual(keeper);
  const denied = await send(["guest"]);
  expect(denied.refusal).toBeDefined();
  expect(denied.state.deliveries).toBeUndefined();
  expect(denied.state.entities.find((e) => e.objectId === "glass")?.heldBy).toEqual({
    kind: "persona",
    personaId: visitor.personaId,
  });
});
