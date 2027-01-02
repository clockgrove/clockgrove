// test-tier: 0
// test-seconds: 0.2
// test-claim: A resident believes what it saw or heard a visitor do to what is another's: who took
//   it in the light, into a hand or a bag, only that something broke in the dark; a replay of the
//   journal distinguishes transfers from agreed trades; what a character does when asked is
//   its own deed, and food or a bandage given to someone is a kindness, and no return when it was
//   theirs; and it perceives every thing a visitor picks up, puts down or puts away where a visitor
//   there would, by the light the act leaves, a rule tells each act from the others, and only a
//   deed is remembered, including a forced fastening when the pack installs a deed policy

import type { PrincipalId, SpaceId, StreamId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState, madeAmountId, type WorldState } from "@clockgrove/domain";
import {
  type BeliefHistoryRevision,
  DEFAULT_BELIEF_POLICY,
  emptyVisitorSenses,
  type PerceivedCognition,
  type PerceivedRuleEvent,
  type Possession,
  perceivedRuleEvents,
  perceives,
  perceptionPolicyOf,
  resolveAnchoredPerception,
  reviseWorldBeliefs,
  tellOfDeed,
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
  visitorActsDone,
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
const theirs = (objectId: string, keeper: string) => ({
  objectId,
  owner: { kind: "character", objectId: keeper },
});
const ownership = {
  schemaVersion: 1,
  belongings: [
    ...["flock", "jar", "logs"].map((id) => theirs(id, "keeper")),
    theirs("mallet", "smith"),
  ],
};
const senses = (dark: boolean, access: readonly object[] = [], deeds = false) =>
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
          access,
        },
      },
    },
    ...(deeds
      ? [{ id: "deeds", version: 1, value: { type: "clockgrove.deed-policy", schemaVersion: 1 } }]
      : []),
    { id: "ways", version: 1, value: visitors(dark) },
    {
      id: "rules",
      version: 1,
      value: { type: "clockgrove.world-behavior-policy", policy: { ownership } },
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

/** What each resident comes to believe of Ada's acts in the hall, one after another. */
const acts = async (...[dark, ...rest]: Parameters<typeof lived>) =>
  (await lived(dark, ...rest)).beliefs;

/** The same, with what each could answer by a rule, how many of them it remembers, and the journal. */
async function lived(
  dark: boolean,
  steps: readonly Act[],
  start = birth,
  more: object = {},
  rules = {},
  access: readonly object[] = [],
  burning: readonly string[] = [],
  deeds = false,
) {
  const perception = senses(dark, access, deeds);
  const page: (WorldCommandAppend["events"][number] & { commandId: string })[] = [];
  const live: PerceivedCognition[] = [];
  let state: WorldState = start;
  for (const [index, [type, payload, held]] of steps.entries()) {
    let warningActHash: string | undefined;
    const submit = async (confirmCommandId?: string) => {
      const request = fixtureRequest(
        { ...FIXTURE_SCOPE, ...visitor, spaceId: hall } as never,
        `act-${index}${confirmCommandId ? "-yes" : ""}`,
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
            payload: {
              schemaVersion: 1,
              ...payload,
              ...(confirmCommandId && { confirmCommandId }),
            },
          },
        } as never,
        {
          visitors: {
            policy: { ...visitors(dark), ...more },
            contentHash: "pack",
            spaceDefinitions,
          },
          behavior: {
            behaviorFor: async () =>
              ({ contentHash: "pack", policy: { ...rates, ownership, ...rules } }) as never,
          },
          perception: { policyFor: async () => perception },
          journal: {
            async executeWorldCommand(_: unknown, step: (locked: never) => WorldCommandAppend) {
              append = step({
                warningActHash,
                document: { state, randomState: "untouched", schedules: [] },
                schedules: [],
                coveredHeadSequence: 0n,
                revision: state.revision,
                packContentHash: "pack",
                visitorAnchor: hall,
                visitorSenses: { ...emptyVisitorSenses, burning },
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
      return { request, append };
    };
    let { request, append } = await submit();
    const warning = (append.stableResult as { refusal?: { code: string; actHash: string } })
      .refusal;
    if (warning?.code === "confirmation-required") {
      expect(append.events).toEqual([]);
      warningActHash = warning.actHash;
      ({ request, append } = await submit(request.command.commandId));
    }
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
          salience: {
            policyVersion:
              draft.payload.sourceEventType === "visitor.mobility"
                ? "clockgrove-salience@2"
                : "clockgrove-deed-salience@1",
          },
        });
    }
    const told = append.events.map((event) => commonsReceipt(event as never));
    expect(
      told.filter(({ payload }) => "deeds" in (payload as object) || "did" in (payload as object)),
    ).toEqual([]);
    for (const it of told) expect(it.payloadHash).toBe(computePayloadHash(it.payload));
    // A sound tells nobody but the doer what it was made on.
    const heard = live.filter(({ draft }) => dark && draft.actorId !== "smith");
    const named = heard.map(({ draft: { payload } }) => payload.perceived as { targetId?: string });
    expect(named.filter((what) => what?.targetId === "jar")).toEqual([]);
  }
  // One next door who knows the jar by its sound is told no more by the sound of a deed, only by its
  // crash when it breaks in a fall.
  const crashes = page.filter(({ payload }) => "notice" in (payload as object));
  const crashed = new Set<unknown>(crashes.map(({ eventId }) => eventId));
  for (const { draft } of live)
    if (draft.actorId === "porter" && !crashed.has(draft.payload.sourceEventId))
      expect(draft.payload.perceived ?? {}).not.toHaveProperty("recognizedId");
  const history: BeliefHistoryRevision[] = [];
  const revised = reviseWorldBeliefs(live, {
    policy: DEFAULT_BELIEF_POLICY,
    scope: { worldId: "world", timelineId: "live" },
    history,
  });
  const beliefs: Record<string, unknown[]> = {};
  const known: Record<string, PerceivedRuleEvent[]> = {};
  const episodes: Record<string, number> = {};
  for (const actorId of perception.actors) {
    const rebuilt = await rebuild(perception, actorId, [start, state], () =>
      physicalSources(page as never),
    );
    expect(rebuilt).toEqual(
      revised.perceptions.map(({ draft }) => draft).filter((draft) => draft.actorId === actorId),
    );
    for (const { type, payload } of rebuilt) {
      if (type !== "PerceptionRecorded" || payload.detailLevel !== "reduced") continue;
      const view = payload.perceived as { handling?: object };
      if (view.handling) expect(Object.keys(view.handling)).toEqual(["act"]);
    }
    known[actorId] = perceivedRuleEvents(
      rebuilt,
      () => [],
      (id) => visitorActsDone(page.find((event) => event.eventId === id)!.payload),
    );
    episodes[actorId] = rebuilt.filter(({ type }) => type === "EpisodeRecorded").length;
    beliefs[actorId] = rebuilt
      .filter(({ type }) => type === "BeliefRevised")
      .map(({ payload }) => [(payload.proposition as { relation: string }).relation, payload.deed]);
  }
  const tells = (actor: string) =>
    revised.perceptions.flatMap(({ draft }) =>
      draft.actorId === actor && draft.type === "BeliefRevised" && draft.payload.deed
        ? [
            tellOfDeed(draft.payload as unknown as Parameters<typeof tellOfDeed>[0], "listener")
              .deed,
          ]
        : [],
    );
  return { beliefs, known, episodes, page, state, perception, tells };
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

it("remembers forced entry only as witnessed, live and on replay", async () => {
  const force: Act = ["visitor.force", { target: "jar" }, []];
  const policy = {
    fastenings: [
      { id: "lid", kind: "latch", on: { entityId: "jar" }, fastened: true, withstands: 1 },
    ],
  };
  const visible = [["forced", what]];
  const distant = [["forced", { ...heard, heard: { at: "yard", distance: 1, way: hall } }]];
  const lit = await lived(false, [force], birth, policy, {}, [], [], true);
  expect(lit.page.find((event) => event.type === "visitor.fastening")?.payload).toMatchObject({
    outcome: "forced",
    entry: { deed: { ownerId: "keeper", kind: "forced" } },
  });
  expect(lit.beliefs).toEqual({
    keeper: visible,
    smith: visible,
    porter: distant,
  });
  const unseen = [["forced", { ...heard, placeId: hall }]];
  expect(await acts(true, [force], birth, policy, {}, [], [], true)).toEqual({
    keeper: unseen,
    smith: unseen,
    porter: distant,
  });
  const door: Act = ["visitor.force", { target: "north" }, []];
  const home = {
    entities: ["smith", "keeper"].map((id) => ({ ...named(id), manner: { home: hall } })),
    fastenings: [
      {
        id: "door",
        kind: "latch",
        on: { spaceId: hall, exit: "north" },
        fastened: true,
        withstands: 1,
      },
    ],
  };
  const household = [
    ["forced", { ...seen, ownerId: "keeper", doer }],
    ["forced", { ...seen, ownerId: "smith", doer }],
  ];
  expect(await acts(false, [door], birth, home, {}, [], [], true)).toEqual({
    keeper: household,
    smith: household,
    porter: distant,
  });
  const plain = await lived(false, [force], birth, policy);
  expect(plain.beliefs).toEqual({ keeper: [], smith: [], porter: [] });
  expect(plain.page.find((event) => event.type === "visitor.fastening")?.payload).toEqual({
    latch: { id: "lid", condition: "broken" },
    displaced: [],
    outcome: "forced",
    work: {
      spaceId: hall,
      seen: ["keeper", "smith"],
      reduced: [],
      targetId: "jar",
      handling: { act: "forced open", name: "a visitor", thing: "jar" },
    },
    revision: "8",
    simulationTime: "100",
  });
});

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

it("remembers skill misses by sight and successful taking by its deed", async () => {
  const ada = { principalId: "player", worldMembershipId: "member", personaId: "ada" };
  const player = { ...ada, status: "playing", agrees: false, score: 0, awarded: [] };
  const open = [{ gameId: "game-1", game: "heist", since: 100n, players: [player], invited: [] }];
  const games = { started: [{ game: "heist", count: 1 }], open, ended: [], tables: [] };
  const good = { happens: true, words: "Got it." };
  const lift = {
    id: "lift",
    act: { kind: "pickup", ...jar },
    good,
    poor: { happens: false, words: "Slipped." },
  };
  const rules = { players: { min: 1, max: 1 }, endings: [], givingUp: {}, agreeing: {} };
  const heist = { id: "heist", start: { on: "players" }, ...rules };
  const claim = { gameId: "game-1", result: "good", type: "visitor.mobility" };
  const tried: Act = ["visitor.try", { ...claim, action: { action: lift.act } }, []];
  const start = createWorldState({ ...birth, games } as never);
  const known = [["took", what]];
  const believed = await acts(false, [tried], start, { games: [{ ...heist, tests: [lift] }] });
  expect(believed).toEqual({ keeper: known, porter: [], smith: known });
  const miss: Act = ["visitor.try", { ...tried[1], result: "poor" }, []];
  for (const [dark, blind] of [
    [false, false],
    [true, false],
    [false, true],
  ] as const) {
    const { episodes, beliefs, page } = await lived(dark, [miss], start, {
      ...(blind && { facts: [{ subject: "thing", fact: "senses", value: ["hearing"] }] }),
      games: [{ ...heist, tests: [lift] }],
    });
    expect(episodes).toEqual({
      keeper: dark || blind ? 0 : 1,
      smith: dark || blind ? 0 : 1,
      porter: 0,
    });
    expect(beliefs).toEqual({ keeper: [], smith: [], porter: [] });
    expect(page.map((e) => e.type)).toEqual(["visitor.commons"]);
    expect(commonsReceipt(page[0] as never).payload).not.toHaveProperty("miss");
  }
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
  const actor = {
    integratedAt: 100n,
    meters: [
      {
        name: "hunger",
        value: 5000,
        perInterval: 0,
        remainder: 0n,
        relief: "food",
        reliefPerUnit: 3000,
      },
    ],
  };
  const entities = birth.entities.map((entity) =>
    entity.objectId === "smith" ? { ...entity, actor, useCondition: { mark: 2 } } : entity,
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

it("lets an owner see what they allowed taken, as theirs still", async () => {
  const allows = [{ kind: "persona", personaId: "ada" }];
  const lent = createWorldState({
    ...birth,
    entities: birth.entities.map((entity) =>
      entity.objectId === "jar"
        ? {
            ...entity,
            ownership: {
              ...{ owner: { kind: "character", objectId: "keeper" }, by: "pack", since: 0n },
              allows,
            },
          }
        : entity,
    ),
  } as never);
  const { keeper } = await acts(false, [move({ kind: "pickup", ...jar }, [])], lent);
  expect(keeper).toEqual([["took", { ...what, allowed: true }]]);
});

function jarAndBag(rules = {}) {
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
    acts(
      false,
      steps,
      from,
      {
        carrying: true,
        entities: [...entities, named("bag")],
        mobility: {
          ...mobility,
          archetypes: [{ id: "thing", mobility: "world", container: { open: true } }],
          bindings: [
            { ...mobility.bindings[0]!, rules: { ...allowed, removeFromContainer: allow } },
          ],
          lids: [{ objectId: "bag", open }],
        },
      },
      rules,
    );
  return { start, inBag, believed };
}

it("credits a household return to the jar's owner, live and on replay", async () => {
  const family = { kind: "household", householdId: "keepers" };
  const { inBag, believed } = jarAndBag({
    ownership: {
      ...ownership,
      households: [{ id: family.householdId, members: ["keeper"] }],
      belongings: [...ownership.belongings, { objectId: "bag", owner: family }],
    },
  });
  expect(await believed([inBag("placeInContainer", ["jar"])])).toEqual({
    keeper: [["returned", what]],
    smith: [["returned", what]],
    porter: [],
  });
});

it("credits a kindness for a load left with its owner in an unowned bag", async () => {
  const { start, inBag, believed } = jarAndBag();
  const place = inBag("placeInContainer", ["jar"]);
  expect(await believed([place])).toEqual({
    keeper: [["returned", what]],
    smith: [["returned", what]],
    porter: [],
  });
  const away = createWorldState({
    ...start,
    entities: start.entities.map((one) =>
      one.objectId === "keeper" ? { ...one, spaceId: "yard" } : one,
    ),
  } as never);
  expect(await believed([place], away)).toEqual({ keeper: [], smith: [], porter: [] });
});

it("sees another's thing taken once, put into the visitor's bag or already in a bag it picks up", async () => {
  const { start, inBag, believed } = jarAndBag();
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

/** The acts told apart in what a character knows, each as `act thing-or-person …`, by event. */
const told = (known: readonly PerceivedRuleEvent[]) =>
  known.map(({ payload: { acts = [] } }) =>
    acts.map(({ act, about }) => [act, ...about].join(" ")),
  );

it("perceives each thing a visitor handles as a visitor there would, and tells the acts apart", async () => {
  const more = ["bag", "can", "cup"].map((id) => at(id, hall, 5, thing("oak", 50))) as never[];
  const entities = [...more, ...birth.entities].sort((a, b) => (a.objectId < b.objectId ? -1 : 1));
  const body = {
    ...visitor,
    worldMembershipId: "member",
    spaceId: hall,
    placedBy: "join",
    turn: 1,
  };
  const visiting = [{ ...body, discoveries: [], crossings: [] }];
  const start = createWorldState({ ...birth, entities, visitors: visiting } as never);
  const { mobility, entities: things } = visitors(false);
  const rules = {
    ...mobility.bindings[0]!.rules,
    placeInContainer: allow,
    removeFromContainer: allow,
  };
  const map = {
    entities: [...things, named("bag"), named("can"), named("cup")],
    mobility: {
      ...mobility,
      archetypes: [{ id: "thing", mobility: "world", container: { open: true } }],
      bindings: [{ ...mobility.bindings[0]!, rules }],
    },
  };
  const to = (objectId: string) => ({ recipient: { kind: "character", objectId } });
  const [cup, inBag] = [{ objectId: "cup" }, { containerId: "bag" }];
  const steps = [
    move({ kind: "pickup", ...cup }, []),
    move({ kind: "placeInContainer", ...cup, ...inBag }, ["cup"]),
    move({ kind: "removeFromContainer", ...cup, ...inBag }, []),
    move({ kind: "drop", ...cup }, ["cup"]),
    move({ kind: "placeInContainer", ...jar, ...inBag }, ["jar"]),
    move({ kind: "pickup", objectId: "bag" }, []),
    move({ kind: "give", ...cup, ...to("keeper") }, ["cup"]),
    move({ kind: "removeFromContainer", ...jar, ...inBag }, []),
    [
      "visitor.ask",
      { characterId: "smith", action: { kind: "drop", objectId: "can" } },
      ["can@smith"],
    ],
    // Whoever leaves the world puts down all they hold, each thing as an act of its own.
    ["visitor.leave", {}, ["can", "jar"]],
  ] as Act[];
  const lit = await lived(false, steps, start, map, {}, [
    { observerId: "smith", effect: "reduce" },
  ]);
  expect(told(lit.known.keeper!)).toEqual([
    ["picked-up cup"],
    ["put-away cup bag"],
    ["picked-up cup bag"],
    ["put-down cup"],
    ["returned keeper jar bag"],
    ["picked-up bag", "took keeper jar"],
    ["gave keeper cup"],
    ["took keeper jar bag"],
    ["put-down can"],
    ["put-down can"],
    ["returned keeper jar"],
    [], // The departure itself handles nothing.
  ]);
  // An unclear sight tells what was done, not to what, nor what went along inside.
  expect(told(lit.known.smith!)).toEqual(
    told(lit.known.keeper!)
      .slice(0, -1)
      .map(([first]) => [first!.split(" ")[0]]),
  );
  expect(lit.known.porter).toEqual([]);
  // Full sight remembers each act and the departure, but only deeds change beliefs.
  expect(lit.beliefs.keeper!.map((each) => (each as unknown[])[0])).toEqual([
    "returned",
    "took",
    "gave",
    "took",
    "returned",
  ]);
  expect(lit.episodes).toEqual({ keeper: 12, porter: 0, smith: 11 });

  // A rule about a gift to the keeper answers only that, and one about a theft from it only those.
  const answered = (act: string, aboutId: string | null, by = "keeper") =>
    lit.known[by]!.flatMap((event, index) => {
      const waits = { kind: "perception", characterId: by, sense: "sight", act, aboutId };
      return perceives({ ...waits, eventType: "visitor.mobility" } as never, event) ? [index] : [];
    });
  expect(answered("gave", "keeper")).toEqual([6]);
  expect(answered("took", "keeper")).toEqual([5, 7]);
  expect(answered("returned", "keeper")).toEqual([4, 10]);
  expect(answered("picked-up", "jar")).toEqual([]);
  expect(answered("put-away", "bag")).toEqual([1]);
  expect([answered("took", null, "smith"), answered("gave", "keeper", "smith")]).toEqual([[7], []]);

  // A visitor standing where each resident does perceives the first act alike, and nobody in the dark.
  for (const dark of [false, true]) {
    const { known, page, state, perception } = await lived(dark, [steps[0]!], start, map);
    const [event] = page;
    for (const [by, spaceId] of Object.entries({ keeper: hall, porter: "yard" })) {
      const visitor = resolveAnchoredPerception(
        state,
        {
          ...{ eventId: event!.eventId, commandId: event!.commandId, targetId: "cup" },
          ...{ spaceId: hall, type: "visitor.mobility", modality: "sight" },
        },
        perception,
        { observerId: "eve", spaceId: spaceId as SpaceId, ceiling: "full" },
        { personaId: "eve", senses: emptyVisitorSenses, policy: visitors(dark) } as never,
      );
      const seen = visitor && [[visitor.modality, visitor.detailLevel, visitor.targetId]];
      expect(seen ?? []).toEqual(!dark && by === "keeper" ? [["sight", "full", "cup"]] : []);
      expect(known[by]!.map(({ payload }) => [payload.sense, "full", ...payload.about])).toEqual(
        seen ?? [],
      );
    }
  }
});

it("sees an act by the light it leaves, as a visitor there does", async () => {
  const { mobility, entities: things } = visitors(true);
  const rules = {
    ...mobility.bindings[0]!.rules,
    placeInContainer: allow,
    removeFromContainer: allow,
  };
  const map = {
    entities: [...things, named("bag"), named("lamp")],
    mobility: {
      ...mobility,
      archetypes: [{ id: "thing", mobility: "world", container: { open: true } }],
      bindings: [{ ...mobility.bindings[0]!, rules }],
    },
  };
  const lampIn = (containerId?: string) => {
    const lamp = at("lamp", hall, 5, thing("oak", 50));
    const more = [
      at("bag", hall, 5, thing("oak", 50)),
      {
        ...lamp,
        containment: { kind: "object", capacity: 1, ...(containerId && { containerId }) },
      },
    ] as never[];
    const entities = [...more, ...birth.entities].sort((a, b) =>
      a.objectId < b.objectId ? -1 : 1,
    );
    return createWorldState({ ...birth, entities } as never);
  };
  const lamp = { objectId: "lamp", containerId: "bag" };
  const burning = ["lamp"] as never[];
  // The room's one light is brought out of an open bag, which shows it, or put away in it, still in view.
  for (const [step, start, acts] of [
    [move({ kind: "removeFromContainer", ...lamp }, []), lampIn("bag"), [["picked-up lamp bag"]]],
    [move({ kind: "placeInContainer", ...lamp }, ["lamp"]), lampIn(), [["put-away lamp bag"]]],
  ] as const) {
    const { known, page, state, perception } = await lived(
      true,
      [step],
      start,
      map,
      {},
      [],
      burning,
    );
    expect(told(known.keeper!)).toEqual(acts);
    const { eventId, commandId } = page[0]!;
    const visitor = resolveAnchoredPerception(
      state,
      {
        ...{ eventId, commandId, targetId: "lamp", spaceId: hall },
        ...{ type: "visitor.mobility", modality: "sight" },
      },
      perception,
      { observerId: "eve", spaceId: hall, ceiling: "full" },
      {
        ...{ personaId: "eve", senses: { ...emptyVisitorSenses, burning } },
        policy: { ...visitors(true), ...map },
      } as never,
    );
    expect(visitor ? [visitor.detailLevel] : []).toEqual(acts.map(() => "full"));
  }
});

it("tells what is done with part of a heap as with the whole", async () => {
  const kind = { mass: 5, splits: true, archetypeId: "thing@1", one: "one", many: "many" };
  const amounts = { schemaVersion: 1, kinds: [{ ...kind, kind: "log" }] };
  const heap = (id: string) =>
    at(id, hall, 0, { ...thing("oak", 50), resource: { kind: "log", quantity: 9 } });
  const heaps = ["mine", "wood"].map(heap) as never[];
  const entities = [...birth.entities, ...heaps].sort((a, b) => (a.objectId < b.objectId ? -1 : 1));
  const start = createWorldState({ ...birth, entities } as never);
  const part = madeAmountId(start, "log");
  const map = { entities: [...visitors(false).entities, { ...named("wood"), ...heapUsed }] };
  const act = (action: object, ...held: string[]): Act => ["visitor.commons", { action }, held];
  const divide = act({ kind: "amount-divide", objectId: "wood", quantity: 2 });
  const recipient = { kind: "character", objectId: "keeper" };
  const both = async (held: string, before: readonly Act[] = []) => {
    const steps = [
      ...before,
      move({ kind: "pickup", objectId: held }, []),
      move({ kind: "drop", objectId: held }, [held]),
      act({ kind: "amount-join", objectId: held, withObjectId: "mine" }, "mine"),
    ];
    const giving = [...before, move({ kind: "give", objectId: held, recipient }, [held])];
    const seen = [];
    for (const each of [steps, giving])
      seen.push(...told((await lived(false, each, start, map, { amounts })).known.keeper!));
    return seen.flat();
  };
  // Dividing some off where it lies is no act of these; what is then done with it names the heap too.
  const done = ["picked-up", "put-down", "picked-up", "gave keeper"];
  const names = (thing: string) => done.map((did, i) => `${did} ${thing}${i === 2 ? " mine" : ""}`);
  expect(await both("wood")).toEqual(names("wood"));
  expect(await both(part, [divide])).toEqual(names(`${part} wood`));
  // Giving some of what one holds, and putting it in with what lies there, are one act each.
  const give = act({ kind: "amount-give", objectId: "wood", quantity: 2, to: "keeper" }, "wood");
  const down = act({ kind: "amount-join", objectId: "wood", withObjectId: "mine" }, "wood");
  for (const [step, known] of [
    [give, `gave keeper ${part} wood`],
    [down, "put-down wood mine"],
  ] as const)
    expect(told((await lived(false, [step], start, map, { amounts })).known.keeper!)).toEqual([
      [known],
    ]);
  // Put in with a part of a heap, it is put in with that heap.
  const some = act({ kind: "amount-divide", objectId: "mine", quantity: 2 });
  const into = act({ kind: "amount-join", objectId: "wood", withObjectId: part }, "wood");
  const joined = await lived(false, [some, into], start, map, { amounts });
  expect(told(joined.known.keeper!)).toEqual([[`put-down wood ${part} mine`]]);
});

it("rebuilds a transfer as a taking and an agreed trade as no taking", async () => {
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
        ...{ give: crate, want: purse, deadline: 1_000n },
      },
    ],
  } as never);
  const taken = { kind: "food", quantity: 2, fromObjectId: "crate", toObjectId: "purse" };
  const changes = [
    { type: "resource.transferred", payload: taken },
    {
      type: "resource.transferred",
      payload: { kind: "food", quantity: 1, fromObjectId: "purse", toObjectId: "crate" },
    },
  ];
  const events = (
    [
      ["resource.transferred", taken],
      [
        "trade.settled",
        {
          ...{ tradeId: "offer", actorId: "porter", offererActorId: "keeper" },
          receiveObjectId: "purse",
          moves: { changes, hands: [] },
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
        ownership: { schemaVersion: 1, belongings: [theirs("crate", "keeper")] } as never,
      },
      "smith",
      [start, start],
      (from, to) => committed.slice(Number(from) - 1, Number(to)),
      [1n, BigInt(committed.length)],
    );
    return drafts.filter(({ type }) => type === "BeliefRevised").length;
  };
  expect([await believed(events.slice(0, 1)), await believed(events.slice(1))]).toEqual([1, 0]);
});

it("replays a claim as a silent act for residents who saw it", async () => {
  const start = createWorldState({
    ...birth,
    entities: [at("cup", hall, 5, thing("oak", 50)) as never, ...birth.entities],
  });
  const map = { entities: [...visitors(false).entities, named("cup")] };
  const action = { kind: "own-claim", objectId: "cup" };
  const { known } = await lived(false, [["visitor.commons", { action }, []]], start, map);
  expect(told(known.keeper!)).toEqual([["claimed cup"]]);
  expect(known.porter).toEqual([]);
  const dark = await lived(true, [["visitor.commons", { action }, ["cup"]]], start, map);
  expect(dark.known.keeper).toEqual([]);
});

it("keeps only sensed visitor acts in the talk record and recovered deeds", async () => {
  const take = move({ kind: "pickup", ...jar }, []);
  const give = move(
    { kind: "give", ...jar, recipient: { kind: "character", objectId: "keeper" } },
    ["jar"],
  );
  const blind = { facts: [{ subject: "thing", fact: "senses", value: ["touch", "hearing"] }] };
  for (const [dark, map, visible] of [
    [false, {}, true],
    [true, {}, false],
    [false, blind, false],
  ] as const) {
    const { page, beliefs, known, tells } = await lived(dark, [take, give], birth, map);
    const hands = page.filter((one) => one.type === "visitor.mobility").map((one) => one.payload);
    const witnesses = visible ? ["keeper", "smith"] : [];
    expect(hands).toMatchObject([
      { kind: "pickup", witnesses },
      { kind: "give", witnesses, ...(!visible && { feltBy: "keeper" }) },
    ]);
    expect(beliefs.smith).toEqual(visible ? takenAndReturned(what) : []);
    if (!visible) {
      expect(known.smith).toEqual([]);
      expect(tells("smith")).toEqual([]);
    }
    const broken = await lived(dark, [strike], birth, map);
    if (!visible)
      expect(broken.tells("keeper")).toEqual([{ at: 100, atRevision: 8, placeId: hall }]);
    expect(broken.beliefs.keeper).toEqual(visible ? [["broke", what]] : noise);
    const joined = createWorldState({
      ...birth,
      visitors: [
        {
          ...visitor,
          worldMembershipId: "member",
          spaceId: hall,
          placedBy: "join",
          turn: 1,
          discoveries: [],
          crossings: [],
        },
      ],
    } as never);
    const left = await lived(dark, [["visitor.leave", {}, []]], joined, map);
    expect(left.page.find((one) => one.type === "VisitorTransition")?.payload).toMatchObject({
      departures: witnesses,
      ...(!visible && { heardDepartures: ["keeper", "smith"] }),
    });
  }
  const reduced = await lived(false, [take], birth, {}, {}, [
    { observerId: "smith", effect: "reduce" },
  ]);
  expect(reduced.page[0]?.payload).toMatchObject({ witnesses: ["keeper"] });
  expect(reduced.beliefs.smith).toEqual([["took", seen]]);
  // The smith is beside the jar, beyond sight of the visitor at the room origin.
  const far = createWorldState({
    ...birth,
    entities: birth.entities.map((one) =>
      one.objectId === "smith" || one.objectId === "jar"
        ? { ...one, pose: { ...one.pose, coordinates: [2000n, 0n] } }
        : one,
    ),
  } as never);
  const distant = await lived(false, [take], far);
  expect(distant.page[0]?.payload).toMatchObject({ witnesses: [] });
  expect(distant.beliefs.smith).toEqual([["took", { ...seen, thingId: "jar", ownerId: "keeper" }]]);
  expect(distant.tells("smith")).toEqual([
    { at: 100, atRevision: 8, placeId: hall, thingId: "jar", ownerId: "keeper" },
  ]);
});
