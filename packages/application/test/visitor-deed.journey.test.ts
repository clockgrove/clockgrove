// test-tier: 0
// test-seconds: 0.2
// test-claim: A resident believes what it saw or heard a visitor do to what is another's: who took it
//   in the light, into a hand or a bag, only that something broke in the dark; a replay of the journal
//   believes the same, wherever in a trade it stops; what a character does when asked is its own deed,
//   and food or a bandage given to someone is a kindness, and no return when it was theirs

import type { PrincipalId, SpaceId, StreamId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState, madeAmountId, type WorldState } from "@clockgrove/domain";
import {
  type BeliefHistoryRevision,
  DEFAULT_BELIEF_POLICY,
  emptyVisitorSenses,
  type PerceivedCognition,
  type Possession,
  perceptionPolicyOf,
  reviseWorldBeliefs,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  commonsReceipt,
  computePayloadHash,
  decodePartitionState,
  encodePartitionState,
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  physicalSources,
  rebuildActorCognition,
  type WorldCommandAppend,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const hall = "hall" as SpaceId;
const visitor = { personaId: "ada" as WorldPersonaId, principalId: "player" as PrincipalId };
const named = (id: string) => ({ id, name: id, description: id });
const allow = "allow" as const;
const uses = ["strike", "consume"];
const heapUsed = { targetUses: uses, visitorUses: uses };
const visitors = (dark: boolean) => ({
  type: "clockgrove.visitor-policy",
  entrySpaceId: hall,
  spaces: [
    { ...named(hall), ...(dark && { dark: true }), exits: [{ name: "north", to: "yard" }] },
    { ...named("yard"), exits: [{ name: "south", to: hall }] },
  ],
  entities: [
    { ...named("jar"), targetUses: ["strike"], visitorUses: ["strike"] },
    { ...named("mallet"), toolUses: uses },
    ...["flock", "logs", "mine"].map((id) => ({ ...named(id), ...heapUsed })),
    named("keeper"),
    { ...named("smith"), manner: { heeds: ["take", "drop", "give", "use"] } },
  ],
  mobility: {
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "world",
        rules: { pickup: allow, drop: allow, give: allow, moveWithinSpace: allow },
      },
    ],
    archetypes: [{ id: "thing", mobility: "world" }],
    acceptsGifts: ["keeper", "smith"],
  },
});
const senses = (dark: boolean) =>
  perceptionPolicyOf([
    {
      id: "senses",
      version: 1,
      value: {
        type: "clockgrove.perception-policy",
        schemaVersion: 1,
        actors: ["keeper", "porter", "smith"],
        knownSounds: { porter: ["jar"] },
        modality: "sight",
        modalities: {},
        policy: {
          version: 3,
          modalities: [
            { modality: "sight", range: 1000 },
            { modality: "sound", range: 1000 },
          ],
          viewers: [],
          subscribers: [],
          attention: [],
          occlusions: [],
          access: [],
        },
      },
    },
    { id: "ways", version: 1, value: visitors(dark) },
    {
      id: "deeds",
      version: 1,
      value: {
        type: "clockgrove.deed-policy",
        schemaVersion: 1,
        belongings: [
          { objectId: "flock", ownerId: "keeper" },
          { objectId: "jar", ownerId: "keeper" },
          { objectId: "logs", ownerId: "keeper" },
          { objectId: "mallet", ownerId: "smith" },
        ],
      },
    },
  ])!;
const spaceDefinitions = ["hall", "yard"].map((id) => ({
  id,
  version: 1,
  parent: null,
  frame: { frameId: "floor" },
}));
const at = (objectId: string, spaceId: string, x: number, more: object) => ({
  objectId,
  spaceId,
  archetypeId: "thing@1",
  pose: { frameId: "floor", frameVersion: 1, coordinates: [BigInt(x), 0n] },
  ...more,
});
const thing = (material: string, mass: number) => ({
  containment: { kind: "object", capacity: 1 },
  physics: { mass, material, shape: "box", movable: true, breakable: true },
});
const still = { hungerPerInterval: 0, wetnessPerInterval: 0, dryingPerInterval: 0 };
const rates = { version: "1", decisionIntervalMs: 1000n, ...still };
const someone = { conversationMode: "cognitive" };
const birth = createWorldState({
  schemaVersion: 1,
  tenantId: "tenant",
  worldId: "world",
  timelineId: "live",
  partitionId: "partition",
  revision: 7n,
  simulationTime: 100n,
  weather: { rainIntensity: 0 },
  spatialFrames: [
    {
      frameId: "floor",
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
    },
  ],
  entities: [
    at("jar", hall, 0, thing("glass", 300)),
    at("keeper", hall, 1, someone),
    at("mallet", hall, 2, thing("steel", 900)),
    at("porter", "yard", 3, someone),
    at("smith", hall, 4, someone),
  ],
} as never);

/** What is held is Ada's, or another's as `thing@character`. */
type Act = readonly [type: string, payload: object, held: readonly string[]];

/** Ada's acts in the hall, one after another, and what each resident comes to believe of them. */
async function acts(
  dark: boolean,
  steps: readonly Act[],
  start = birth,
  more: object = {},
  rules = {},
) {
  const perception = senses(dark);
  const page: object[] = [];
  const live: PerceivedCognition[] = [];
  let state: WorldState = start;
  for (const [index, [type, payload, held]] of steps.entries()) {
    const request = fixtureRequest(
      { ...FIXTURE_SCOPE, ...visitor, spaceId: hall } as never,
      `act-${index}`,
      [],
    );
    const identity = { ...visitor, worldMembershipId: "member" };
    const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
    let append!: WorldCommandAppend;
    await executeWorldCommand(
      {
        ...request,
        authorization: { ...request.authorization, ...caller },
        authorityDecision: {
          ...request.authorityDecision,
          inputs: {
            ...request.authorityDecision.inputs,
            ...caller,
            ...identity,
            grants: ["runtime:world-command"],
          },
        },
        command: {
          ...request.command,
          type,
          expected: { partitionRevision: state.revision },
          attribution: { ...request.command.attribution, ...identity, effectiveActorId: "ada" },
          payload: { schemaVersion: 1, ...payload },
        },
      } as never,
      {
        visitors: { policy: { ...visitors(dark), ...more }, contentHash: "pack", spaceDefinitions },
        behavior: {
          behaviorFor: async () =>
            ({ contentHash: "pack", policy: { ...rates, ...rules } }) as never,
        },
        perception: { policyFor: async () => perception },
        journal: {
          async executeWorldCommand(_: unknown, step: (locked: never) => WorldCommandAppend) {
            append = step({
              document: { state, randomState: "untouched", schedules: [] },
              schedules: [],
              coveredHeadSequence: 0n,
              revision: state.revision,
              packContentHash: "pack",
              visitorAnchor: hall,
              visitorSenses: emptyVisitorSenses,
              holdings: {
                possessions: held.map((each) => {
                  const [objectId, by] = each.split("@");
                  const ada = { kind: "persona", personaId: "ada" };
                  const holder = by ? { kind: "character", objectId: by } : ada;
                  return { objectId, holder } as Possession;
                }),
                presentPersonas: [],
              },
            } as never);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    expect(append.stableResult, JSON.stringify([type, append.stableResult])).toMatchObject({
      status: "committed",
    });
    state = decodePartitionState(append.state as never).state;
    page.push(
      ...append.events.map((event) => ({ ...event, commandId: request.command.commandId })),
    );
    live.push(...(append.perceptions?.perceptions ?? []));
    const types = new Map<unknown, string>(append.events.map((each) => [each.eventId, each.type]));
    for (const { draft } of append.perceptions?.perceptions ?? []) {
      expect(draft.payload.sourceEventType).toBe(types.get(draft.payload.sourceEventId));
      // An act on amounts is remembered for its deed, never as the ending of a game.
      if (draft.type === "EpisodeRecorded" && type === "visitor.commons")
        expect(draft.payload).toMatchObject({
          salience: { policyVersion: "clockgrove-deed-salience@1" },
        });
    }
    const told = append.events.map((event) => commonsReceipt(event as never));
    expect(told.filter(({ payload }) => "deeds" in (payload as object))).toEqual([]);
    for (const it of told) expect(it.payloadHash).toBe(computePayloadHash(it.payload));
    // A sound tells nobody but the doer what it was made on.
    const heard = live.filter(({ draft }) => dark && draft.actorId !== "smith");
    const named = heard.map(({ draft: { payload } }) => payload.perceived as { targetId?: string });
    expect(named.filter((what) => what?.targetId === "jar")).toEqual([]);
  }
  // One next door who knows the jar by its sound is told no more by the sound of a deed.
  for (const { draft } of live)
    if (draft.actorId === "porter")
      expect(draft.payload.perceived ?? {}).not.toHaveProperty("recognizedId");
  const history: BeliefHistoryRevision[] = [];
  const revised = reviseWorldBeliefs(live, {
    policy: DEFAULT_BELIEF_POLICY,
    scope: { worldId: "world", timelineId: "live" },
    history,
  });
  const beliefs: Record<string, unknown[]> = {};
  for (const actorId of perception.actors) {
    const rebuilt = await rebuild(perception, actorId, [start, state], () =>
      physicalSources(page as never),
    );
    expect(rebuilt).toEqual(
      revised.perceptions.map(({ draft }) => draft).filter((draft) => draft.actorId === actorId),
    );
    beliefs[actorId] = rebuilt
      .filter(({ type }) => type === "BeliefRevised")
      .map(({ payload }) => [(payload.proposition as { relation: string }).relation, payload.deed]);
  }
  return beliefs;
}

/** What the journal of a fork of `start` alone gives one resident, through its first `through` events. */
async function rebuild(
  perception: ReturnType<typeof senses>,
  actorId: string,
  [start, end]: readonly [WorldState, WorldState],
  sources: (from: bigint, to: bigint) => readonly object[],
  [through, head]: readonly [bigint, bigint] = [1n, 1n],
) {
  const unexpected = (): never => {
    throw new Error("unexpected I/O or model call");
  };
  const { drafts } = await rebuildActorCognition(
    {
      tenantId: birth.tenantId,
      principalId: visitor.principalId,
      privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
    },
    birth,
    perception,
    actorId,
    through,
    {
      birth: { readBirth: unexpected },
      decodeResource: unexpected,
      artifacts: { put: unexpected, get: unexpected },
      events: new JournalRangeReader(
        { readPartitionRows: unexpected, readStreamRows: unexpected },
        JOURNAL_EVENT_REGISTRY,
      ),
      snapshots: {
        record: unexpected,
        list: unexpected,
        readCognition: unexpected,
        readCommitted: async () => ({
          scope: { ...birth, spaceId: hall },
          streamId: "scene" as StreamId,
          coveredPartitionSequence: head,
          coveredStreamSequence: 1n,
          continuationOpen: false,
          packContentHash: "pack",
          stored: encodePartitionState({ state: end, randomState: "[1,[]]", schedules: [] }),
        }),
      },
      perceptionBaseline: async () => ({
        state: start,
        coveredPartitionSequence: 0n,
        parentTimelineId: "parent",
        replay: unexpected,
        historyAtCut: async () => ({ beliefs: [], relationships: [] }),
        perceptionSequence: 0n,
        drafts: [],
        sources: async (from: bigint, to: bigint) => sources(from, to),
      }),
    } as never,
    DEFAULT_BELIEF_POLICY,
  );
  return drafts;
}

const move = (action: object, held: readonly string[]): Act => [
  "visitor.mobility",
  { action },
  held,
];
const strike: Act = [
  "visitor.use",
  { toolId: "mallet", targetId: "jar", use: "strike" },
  ["mallet"],
];
const jar = { objectId: "jar" };
const doer = { personId: "ada", confidence: 9000, source: "seen", since: 100 };
const seen = { at: 100, atRevision: 8, placeId: hall, source: "seen", since: 100 };
const what = { ...seen, thingId: "jar", ownerId: "keeper", doer };
const heard = { at: 100, atRevision: 8, source: "heard", since: 100 };
const next = [["broke", { ...heard, heard: { at: "yard", distance: 1, way: hall } }]];
const noise = [["broke", { ...heard, placeId: hall }]];
const takenAndReturned = (deed: object) =>
  Object.entries({ took: deed, returned: { ...deed, atRevision: 9 } });

it("knows a visitor by its deeds in the light, and by their noise in the dark, live and on replay", async () => {
  // Nobody hears a hand close on a jar, so the porter next door knows nothing of the first two.
  const recipient = { kind: "character", objectId: "keeper" };
  const taken = move({ kind: "pickup", ...jar }, []);
  const back = move({ kind: "give", ...jar, recipient }, ["jar"]);
  const known = takenAndReturned(what);
  expect(await acts(false, [taken, back])).toEqual({ keeper: known, porter: [], smith: known });
  const broke = [["broke", what]];
  expect(await acts(false, [strike])).toEqual({ keeper: broke, porter: next, smith: broke });
  // In the dark a taking is not noticed at all, and a breaking is a noise in the room.
  expect(await acts(true, [strike])).toEqual({ keeper: noise, porter: next, smith: noise });
});

it("knows a visitor by what a test of skill let it take as by a plain taking", async () => {
  const ada = { principalId: "player", worldMembershipId: "member", personaId: "ada" };
  const player = { ...ada, status: "playing", agrees: false, score: 0, awarded: [] };
  const open = [{ gameId: "game-1", game: "heist", since: 100n, players: [player], invited: [] }];
  const games = { started: [{ game: "heist", count: 1 }], open, ended: [], tables: [] };
  const good = { happens: true, words: "Got it." };
  const lift = { id: "lift", act: { kind: "pickup", ...jar }, good };
  const rules = { players: { min: 1, max: 1 }, endings: [], givingUp: {}, agreeing: {} };
  const heist = { id: "heist", start: { on: "players" }, ...rules };
  const claim = { gameId: "game-1", result: "good", type: "visitor.mobility" };
  const tried: Act = ["visitor.try", { ...claim, action: { action: lift.act } }, []];
  const start = createWorldState({ ...birth, games } as never);
  const known = [["took", what]];
  const believed = await acts(false, [tried], start, { games: [{ ...heist, tests: [lift] }] });
  expect(believed).toEqual({ keeper: known, porter: [], smith: known });
});

it("knows a character by the deeds a visitor asks of it, in the light and in the dark", async () => {
  const who = { characterId: "smith" };
  const ask = (action: object, held: string[]): Act => ["visitor.ask", { ...who, action }, held];
  const by = { ...what, doer: { ...doer, personId: "smith" } };
  const give = (recipient: object) => ask({ kind: "give", ...jar, recipient }, ["jar@smith"]);
  const take = ask({ kind: "take", ...jar }, []);
  const back = give({ kind: "character", objectId: "keeper" });
  const know = (keeper: object[], porter: object[] = []) => ({ keeper, porter, smith: [] });
  const both = know(takenAndReturned(by));
  expect(await acts(false, [take, back])).toEqual(both);
  // Set down before its owner it is given back; handed to the visitor, it is a gift to them.
  expect(await acts(false, [take, ask({ kind: "drop", ...jar }, ["jar@smith"])])).toEqual(both);
  expect(await acts(false, [give({ kind: "persona", personaId: "ada" })])).toEqual(
    know([["gave", { ...by, ownerId: "ada" }]]),
  );
  expect(await acts(true, [take])).toEqual(know([]));
  const breaking = [ask({ kind: "use", ...strike[1] }, ["mallet@smith"])];
  expect(await acts(false, breaking)).toEqual(know([["broke", by]], next));
  expect(await acts(true, breaking)).toEqual(know(noise, next));
});

it("knows a visitor who feeds or bandages someone by the kindness, even with what it took from them", async () => {
  const zero = { wetness: 0, hungerRemainder: 0n, wetnessRemainder: 0n };
  const needs = { ...zero, hunger: 5000, integratedAt: 100n };
  const entities = birth.entities.map((entity) =>
    entity.objectId === "smith" ? { ...entity, needs, useCondition: { mark: 2 } } : entity,
  );
  const start = createWorldState({ ...birth, entities } as never);
  const facts = [
    { subject: "mallet", fact: "food", value: "meat" },
    { subject: "mallet", fact: "feeds", value: 3000 },
    { subject: "mallet", fact: "serves", value: "bandage" },
    { subject: "thing", fact: "eats", value: ["meat"] },
  ];
  const theirs = { ...what, thingId: "mallet", ownerId: "smith" };
  const taken = ["took", theirs];
  const gave = [taken, ["gave", { ...theirs, atRevision: 9 }]];
  const pickup = move({ kind: "pickup", objectId: "mallet" }, []);
  for (const [use, known] of Object.entries({ feed: gave, bind: gave, show: [taken] })) {
    const tend: Act = ["visitor.use", { toolId: "mallet", targetId: "smith", use }, ["mallet"]];
    const all = { keeper: known, porter: [], smith: known };
    expect(await acts(false, [pickup, tend], start, { facts })).toEqual(all);
  }
});

it("sees another's thing taken once, put into the visitor's bag or already in a bag it picks up", async () => {
  const bag = { objectId: "bag", spaceId: hall, archetypeId: "thing@1" };
  const start = createWorldState({
    ...birth,
    entities: [
      {
        ...birth.entities.find(({ objectId }) => objectId === "mallet")!,
        ...bag,
        containment: { kind: "object", capacity: 2 },
      },
      ...birth.entities,
    ],
  } as never);
  const inBag = (kind: string, held = ["bag"]) => move({ kind, ...jar, containerId: "bag" }, held);
  const { mobility, entities } = visitors(false);
  const allowed = { ...mobility.bindings[0]!.rules, placeInContainer: allow };
  const believed = (steps: readonly Act[], from = start, open = true) =>
    acts(false, steps, from, {
      carrying: true,
      entities: [...entities, named("bag")],
      mobility: {
        ...mobility,
        archetypes: [{ id: "thing", mobility: "world", container: { open: true } }],
        bindings: [{ ...mobility.bindings[0]!, rules: { ...allowed, removeFromContainer: allow } }],
        lids: [{ objectId: "bag", open }],
      },
    });
  const taken = (deed: object) => ({
    keeper: [["took", deed]],
    porter: [],
    smith: [["took", deed]],
  });
  expect(await believed([inBag("placeInContainer"), inBag("removeFromContainer")])).toEqual(
    taken(what),
  );
  // Left in a bag that is nobody's, the jar is taken with the bag, and not again out of it.
  const bagged = [
    inBag("placeInContainer", []),
    move({ kind: "pickup", objectId: "bag" }, []),
    inBag("removeFromContainer"),
  ];
  expect(await believed(bagged)).toEqual(taken({ ...what, atRevision: 9 }));
  // Nobody sees what a shut bag holds.
  const shut = createWorldState({
    ...start,
    entities: start.entities.map((entity) =>
      entity.objectId === "jar"
        ? { ...entity, containment: { ...entity.containment, containerId: "bag" } }
        : entity,
    ),
  } as never);
  expect(await believed([bagged[1]!], shut)).toEqual(taken(what));
  expect(await believed([bagged[1]!], shut, false)).toEqual({ keeper: [], porter: [], smith: [] });
});

it("knows a visitor by what it does with some of another's heap as with the whole", async () => {
  const kind = { mass: 5, splits: true, archetypeId: "thing@1", one: "one", many: "many" };
  const kinds = ["log", "fence"].map((name) => ({ ...kind, kind: name }));
  const [needs, makes] = [[{ kind: "log", quantity: 2 }], { kind: "fence", quantity: 1 }];
  const recipe = { id: "fence", name: "One", uses: needs, makes };
  const amounts = { schemaVersion: 1, kinds, recipes: [recipe] };
  const resource = { kind: "log", quantity: 9 };
  const heap = (id: string, more = {}) =>
    at(id, hall, 0, { ...thing("oak", 50), resource, ...more });
  const heaps = [heap("flock", someone), heap("logs"), heap("mine")] as never[];
  const entities = [...birth.entities, ...heaps].sort((a, b) => (a.objectId < b.objectId ? -1 : 1));
  const start = createWorldState({ ...birth, entities } as never);
  const part = madeAmountId(start, "log");
  const act = (action: object, ...held: string[]): Act => ["visitor.commons", { action }, held];
  const divide = act({ kind: "amount-divide", objectId: "logs", quantity: 2 });
  const back = { kind: "amount-join", objectId: part, withObjectId: "logs" };
  const join = { kind: "amount-join", objectId: "logs", withObjectId: "mine" };
  const give = { kind: "amount-give", objectId: "logs", quantity: 2, to: "smith" };
  const make = { kind: "amount-make", recipeId: "fence", times: 1 };
  const pickup = move({ kind: "pickup", objectId: part }, []);
  const use = (use: string, targetId = "logs") =>
    [strike[0], { ...strike[1], targetId, use }, strike[2]] as const;
  for (const [steps, known] of [
    [[divide, act(back)], []],
    [
      [divide, pickup, act(back, part)],
      [`took ${part}`, `returned ${part}`],
    ],
    [[act(join, "mine")], ["took logs"]],
    [[act(make, "logs")], ["took some logs"]],
    [[act(give, "logs")], [`gave ${part}`]],
    [[use("strike")], ["broke some logs"]],
    [[use("consume")], ["took some logs"]],
    [[use("strike", "flock")], ["broke some flock"]],
  ] as [Act[], string[]][]) {
    const { keeper } = await acts(false, steps, start, {}, { amounts });
    const held = keeper as [string, { part?: true; thingId: string }][];
    expect(held.map(([did, d]) => `${did} ${d.part ? "some " : ""}${d.thingId}`)).toEqual(known);
  }
});

it("rebuilds a trade as agreed up to a cursor that stands between its two transfers", async () => {
  const goods = (objectId: string, x: number) =>
    at(objectId, hall, x, { resource: { kind: "food", quantity: 5 } });
  const crate = { objectId: "crate", kind: "food", quantity: 2 };
  const purse = { objectId: "purse", kind: "food", quantity: 1 };
  const start = createWorldState({
    ...birth,
    entities: [
      goods("crate", 5),
      ...birth.entities.slice(0, 4),
      goods("purse", 6),
      ...birth.entities.slice(4),
    ],
    trades: [
      {
        ...{ tradeId: "offer", actorId: "keeper", receiveObjectId: "crate", toActorId: "porter" },
        ...{ give: crate, want: purse },
      },
    ],
  } as never);
  const events = (
    [
      [
        "resource.transferred",
        { kind: "food", quantity: 2, fromObjectId: "crate", toObjectId: "purse" },
      ],
      [
        "resource.transferred",
        { kind: "food", quantity: 1, fromObjectId: "purse", toObjectId: "crate" },
      ],
      [
        "trade.settled",
        {
          ...{ tradeId: "offer", actorId: "porter", offererActorId: "keeper" },
          receiveObjectId: "purse",
        },
      ],
    ] as const
  ).map(([type, payload], index) => ({
    eventId: `event-${index}`,
    commandId: "command",
    kernelEvent: {
      ...{ tenantId: "tenant", worldId: "world", timelineId: "live", partitionId: "partition" },
      ...{ simulationTime: 100n, policyVersions: {}, schemaVersion: 1, type },
      attribution: {
        ...{ effectiveActorId: "porter", causalRootActionId: "action" },
        authorityDecisionId: "authority",
      },
      payload,
    },
  }));
  const perception = senses(false);
  const believed = async (committed: readonly object[]) => {
    const drafts = await rebuild(
      {
        ...perception,
        deeds: { ...perception.deeds!, owners: { crate: "keeper" } },
      },
      "smith",
      [start, start],
      (from, to) => committed.slice(Number(from) - 1, Number(to)),
      [1n, BigInt(committed.length)],
    );
    return drafts.filter(({ type }) => type === "BeliefRevised").length;
  };
  expect([await believed(events.slice(0, 1)), await believed(events)]).toEqual([1, 0]);
});
