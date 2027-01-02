// test-tier: 0
// test-seconds: 1.5
// test-claim: Visitors divide, join, give, trade and make what comes in amounts with their own
//   hands, single one out, strike a group for a loss that is told, and see amounts in words, with
//   exact numbers only of what they hold, within what the pack lets move and the world has room for;
//   their own words can become just the acts on amounts that are open to them, and the
//   referee sees only available descriptions and distinct hints for claiming and carrying

import type {
  EventId,
  ObjectId,
  PrincipalId,
  SpaceId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import {
  createWorldState,
  reduceWorldEvent,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import {
  countedAmounts,
  countedHandle,
  emptyVisitorSenses,
  initializeNamedRandomStreams,
  lookAsVisitor,
  makeableFrom,
  sensesOf,
  serializeNamedRandomState,
  type VisitorMap,
  visitorsOf,
  withAmounts,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  changesWorld,
  decodeCanonicalNode,
  decodeStoredPartitionDocument,
  executeWorldCommand,
  LivePartition,
  prepareVisitorReferee,
  publicVisitorRefereePayload,
  RefereePrepared,
  replayRecordedReferee,
  replayVisitorEvent,
  settleVisitorReferee,
  type WorldCommandAppend,
} from "../src/index.js";
import type { VisitorOffer } from "../src/visitor/offers.js";
import { operandQuestions, operandsOf } from "../src/visitor/operands.js";
import { bound } from "../src/world-command/resident-offers.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const yard = "yard" as SpaceId;
const allow = "allow" as const;
const thing = (id: string, more = {}) => ({ id, name: id, description: `A ${id}.`, ...more });
const USES = ["strike", "pry", "consume"] as const;
const policy: VisitorMap = {
  carrying: true,
  entrySpaceId: yard,
  spaces: [{ id: yard, name: "Yard", description: "A yard.", exits: [] }],
  entities: [
    thing("logs"),
    thing("purse"),
    thing("flock", { targetUses: USES, visitorUses: USES }),
    thing("stick", { toolUses: USES }),
    thing("crowd"),
    thing("others"),
  ],
  mobility: {
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "world",
        rules: {
          pickup: allow,
          drop: allow,
          give: allow,
          moveWithinSpace: allow,
          crossSpace: allow,
          placeInContainer: allow,
          removeFromContainer: allow,
        },
      },
    ],
    archetypes: [
      { id: "heap", mobility: "world" },
      { id: "stockpile", mobility: "anchored" },
    ],
    acceptsGifts: [],
  },
};
const kind = (one: string, many: string, mass: number, more = {}) => ({
  kind: one,
  one,
  many,
  mass,
  splits: true,
  archetypeId: "heap@1",
  ...more,
});
const amounts = {
  schemaVersion: 1 as const,
  kinds: [
    kind("log", "logs", 500),
    kind("coin", "coins", 5),
    kind("sheep", "sheep", 60_000, { names: ["Bramble"], lostPerBlow: 2 }),
    kind("fence", "fences", 1500, {
      uses: ["strike"],
      physics: { material: "oak", shape: "box", breakable: true },
    }),
    kind("bell", "bells", 200, { splits: false }),
  ],
  recipes: [
    {
      id: "fence",
      name: "A fence",
      uses: [{ kind: "log", quantity: 3 }],
      makes: { kind: "fence", quantity: 1 },
    },
  ],
};
const spaceDefinitions = [
  { id: "yard", version: 1, parent: null, frame: { frameId: "yard-floor" } },
];
const heap = (objectId: string, name: string, quantity: number) => ({
  objectId,
  spaceId: yard,
  archetypeId: "heap@1",
  pose: { frameId: "yard-floor", frameVersion: 1, coordinates: [0n, 0n] },
  containment: { kind: "object", capacity: 1 },
  resource: { kind: name, quantity },
  physics: { movable: true, mass: 900, material: "oak", shape: "box", breakable: true },
});
const { resource: _none, ...stick } = heap("stick", "log", 1);
const start = createWorldState({
  schemaVersion: 1,
  tenantId: "tenant",
  worldId: "world",
  timelineId: "live",
  partitionId: "partition",
  revision: 7n,
  simulationTime: 100n,
  weather: { rainIntensity: 0 },
  trades: [],
  spatialFrames: [
    {
      frameId: "yard-floor",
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
    heap("logs", "log", 20),
    heap("purse", "coin", 12),
    heap("flock", "sheep", 22),
    heap("crowd", "sheep", 300),
    stick,
  ],
} as never);

const behavior = {
  schemaVersion: 1,
  packId: "pack",
  packVersion: "1.0.0",
  contentHash: "a".repeat(64),
  archetypes: ["heap@1", "stockpile@1"],
  policy: {
    schemaVersion: 1,
    version: "1",
    decisionIntervalMs: 1000n,
    hungerPerInterval: 0,
    wetnessPerInterval: 0,
    dryingPerInterval: 0,
    amounts,
    trading: { schemaVersion: 1 },
  },
};

const RANDOM = serializeNamedRandomState(
  initializeNamedRandomStreams({ version: 1, seed: "yard" }, []),
);

type Heap = ReturnType<typeof heap> & { readonly made?: true };
interface Yard {
  readonly more?: readonly Heap[];
  /** What Ada and Bob hold besides the logs, the stick and the purse. */
  readonly held?: Readonly<Record<string, "ada" | "bob">>;
  readonly map?: VisitorMap;
  readonly facts?: readonly object[];
  readonly comes?: typeof amounts;
}

/** A yard with Ada and Bob in it, whose acts are journaled, and replayed as they are. */
function theYard({
  more = [],
  held: besides = {},
  map = policy,
  facts = [],
  comes = amounts,
}: Yard = {}) {
  const holders: Yard["held"] = { logs: "ada", stick: "ada", purse: "bob", ...besides };
  let refusal: { code: string; reason: string } | undefined;
  let state: WorldState = createWorldState({
    ...start,
    visitors: ["ada", "bob"].map((personaId, index) => ({
      personaId,
      principalId: personaId + "-player",
      worldMembershipId: "member",
      spaceId: yard,
      turn: index + 1,
      placedBy: personaId,
      discoveries: [],
      crossings: [],
    })),
    entities: [...start.entities, ...more].map((entity) => {
      const personaId = holders[entity.objectId];
      return personaId ? { ...entity, heldBy: { kind: "persona", personaId } } : entity;
    }),
  } as never);
  let warningActHash: string | undefined;
  let warningId: string | undefined;
  let acts = 0;
  const possessions = () => visitorsOf(state).held();
  const act = async (personaId: "ada" | "bob", type: string, payload: object) => {
    const who = { personaId, principalId: `${personaId}-player` as PrincipalId };
    const request = fixtureRequest(
      { ...FIXTURE_SCOPE, ...who, spaceId: yard } as never,
      `act-${acts++}`,
      [],
    );
    const identity = { ...who, worldMembershipId: "member" };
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
          attribution: { ...request.command.attribution, ...identity, effectiveActorId: personaId },
          payload: { schemaVersion: 1, ...payload },
        },
      } as never,
      {
        visitors: { policy: map, contentHash: behavior.contentHash, spaceDefinitions, facts },
        referee: {
          alias: "judge",
          words: {
            alias: "words",
            around: {
              people: [personaId === "ada" ? "bob" : "ada"].map((id) => ({ id, name: id })),
              residents: [],
              passed: [],
            },
          },
        },
        behavior: {
          behaviorFor: async () =>
            ({ ...behavior, policy: { ...behavior.policy, amounts: comes } }) as never,
        },
        journal: {
          async executeWorldCommand(_: unknown, step: (locked: never) => WorldCommandAppend) {
            const document = { state, randomState: RANDOM, schedules: [] };
            const locked = {
              warningActHash,
              document,
              schedules: [],
              coveredHeadSequence: 0n,
              revision: state.revision,
              packContentHash: behavior.contentHash,
              visitorAnchor: yard,
              visitorSenses: sensesOf(
                visitorsOf(state),
                state.visitors!.find((b) => b.personaId === personaId),
              ),
              holdings: {
                possessions: possessions(),
                presentPersonas: [personaId === "ada" ? "bob" : "ada"],
              },
            };
            append = step(locked as never);
            // On a live world, where a trade reads only its place, the act comes to the same.
            const live = new LivePartition(document as never);
            const { state: kept, rowChanges: _rows, ...told } = step({ ...locked, live } as never);
            const { state: decoded, rowChanges: _changes, ...plain } = append;
            expect(told).toEqual(plain);
            expect(kept?.stateHash).toBe(decoded?.stateHash);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    warningId = request.command.commandId;
    warningActHash = (append.stableResult as { refusal?: { actHash?: string } }).refusal?.actHash;
    if (append.outcome === "rejected") {
      refusal = (append.stableResult as { refusal: { code: string; reason: string } }).refusal;
      return refusal.code;
    }
    // The journaled events alone leave the world and the hands the act did.
    state = append.events.reduce((at, event) => {
      if (changesWorld(event.type)) return replayVisitorEvent(at, event);
      // Feeling around also records a gesture, which leaves the world unchanged.
      if (event.type === "VisitorSpeech") return at;
      const { kernelEvent } = event.payload as { kernelEvent: never };
      return reduceWorldEvent(at, decodeCanonicalNode(kernelEvent) as WorldEvent);
    }, state);
    expect(state).toEqual(decodeStoredPartitionDocument(append.state!).state);
    expect(state.revision.toString()).toBe((append.stableResult as { revision: string }).revision);
    return append.stableResult as { made: string; lost: object };
  };
  const menu = (personaId: "ada" | "bob") =>
    act(personaId, "visitor.referee", { action: "What now?" }).then(
      () => expect.unreachable("nobody was asked"),
      (asked: { prepared: { request: { menu: { acts: readonly VisitorOffer[] } } } }) =>
        asked.prepared.request.menu.acts,
    );
  return {
    menu,
    refusal: () => refusal,
    confirm: () => ({ confirmCommandId: warningId }),
    act: act as (
      personaId: "ada" | "bob",
      type: string,
      payload: object,
    ) => Promise<{ made: string; lost: object } & string>,
    change: (personaId: "ada" | "bob", action: object) =>
      act(personaId, "visitor.commons", { action }) as Promise<{ made: string } & string>,
    /** What `personaId`'s own words can become on amounts and trades, with the most of each amount. */
    offers: (personaId: "ada" | "bob") =>
      menu(personaId).then((acts) =>
        acts.flatMap(({ act: { kind }, says, asks = {} }) =>
          /^(amount|trade)-/u.test(kind)
            ? [[says, ...Object.values(asks).map((ask) => "most" in ask && ask.most)]]
            : [],
        ),
      ),
    /** What `personaId` counts in their own hands. */
    hands(personaId: "ada" | "bob") {
      const current = { state, possessions: possessions() };
      return countedAmounts({ amounts }, current, personaId as WorldPersonaId).map(
        ({ count, unit }) => `${count} ${unit}`,
      );
    },
    makes: (personaId: "ada" | "bob") =>
      makeableFrom({ amounts }, { state, possessions: possessions() }, personaId as WorldPersonaId),
    look() {
      const look = lookAsVisitor(
        withAmounts(policy, comes, state),
        yard,
        state,
        possessions(),
        "public",
      );
      if (!look.ok) throw new Error("no look");
      return Object.fromEntries(
        look.entities.map(({ id, name, description }) => [id, [name, description]]),
      );
    },
    state: () => state,
    possessions,
  };
}

const total = ({ entities }: WorldState, name: string) =>
  entities.reduce(
    (sum, { resource }) => sum + (resource?.kind === name ? resource.quantity : 0),
    0,
  );

it("moves amounts between visitors' hands by whole units, and shows each what they could know", async () => {
  const world = theYard();
  const { change, hands } = world;
  // Those looking on are told no number; whoever holds the logs has counted them.
  expect(world.look()).toEqual({
    flock: ["flock", "A flock. About twenty sheep."],
    crowd: ["crowd", "A crowd. Sheep, too many to count."],
  });
  expect(hands("ada")).toEqual(["20 logs"]);
  expect(world.makes("ada")).toEqual([{ id: "fence", name: "A fence" }]);
  expect(world.makes("bob")).toEqual([]);

  // Divided in the hand, both parts stay in it; put together again, one does.
  const { made } = await change("ada", {
    kind: "amount-divide",
    objectId: "logs",
    quantity: 8,
  });
  expect(hands("ada")).toEqual(["12 logs", "8 logs"]);
  await change("ada", { kind: "amount-join", objectId: made, withObjectId: "logs" });
  expect(hands("ada")).toEqual(["20 logs"]);
  expect(world.state().entities.some(({ objectId }) => objectId === made)).toBe(false);

  // Five are given to Bob; one who holds nothing of them can give none.
  await change("ada", { kind: "amount-give", objectId: "logs", quantity: 5, to: "bob" });
  await world.act("bob", "visitor.mobility", {
    action: { kind: "accept-gift", giftId: world.state().gifts![0]!.id },
  });
  expect([hands("ada"), hands("bob")]).toEqual([["15 logs"], ["12 coins", "5 logs"]]);
  expect(
    await change("bob", { kind: "amount-give", objectId: "logs", quantity: 1, to: "ada" }),
  ).toBe("unavailable");

  // Six logs for ten coins: offered, then accepted, and settled once.
  await change("ada", {
    kind: "trade-offer",
    to: "bob",
    give: "log",
    giveQuantity: 6,
    want: "coin",
    wantQuantity: 10,
  });
  const { tradeId } = world.state().trades![0]!;
  await change("bob", { kind: "trade-accept", tradeId });
  expect([hands("ada"), hands("bob")]).toEqual([
    ["10 coins", "9 logs"],
    ["6 logs", "5 logs", "2 coins"],
  ]);
  expect(await change("bob", { kind: "trade-accept", tradeId })).toBe("unknown-offer");

  // Three logs make a fence, which stands where its maker does, and the logs are used up.
  const fences = await change("ada", { kind: "amount-make", recipeId: "fence", times: 3 });
  expect(hands("ada")).toEqual(["10 coins", "0 logs"]);
  expect(Object.values(world.look())).toContainEqual(["fences", "A few fences."]);
  expect(await change("ada", { kind: "amount-make", recipeId: "fence", times: 1 })).toBe(
    "not-possible",
  );
  expect(["log", "coin", "fence"].map((name) => total(world.state(), name))).toEqual([11, 12, 3]);
  // What was made is of the substance its kind declares, so a blow meets it.
  const strike = { toolId: "stick", targetId: fences.made, use: "strike" };
  expect(await world.act("ada", "visitor.use", strike)).toMatchObject({
    lost: { kind: "fence", quantity: 1 },
  });
});

it("breaks a made cup, and one of ten, into pieces that are no cup until mended together", async () => {
  const { physics, ...bare } = heap("hammer", "log", 1);
  const { resource: _log, ...iron } = { ...bare, physics: { ...physics, mass: 3000 } };
  const clay = { material: "clay", shape: "box", breakable: true };
  const comes = {
    ...amounts,
    kinds: [...amounts.kinds, kind("cup", "cups", 500, { physics: clay })],
    recipes: [
      {
        ...amounts.recipes[0]!,
        id: "cups",
        uses: [{ kind: "log", quantity: 1 }],
        makes: { kind: "cup", quantity: 1 },
      },
      { ...amounts.recipes[0]!, id: "rack", uses: [{ kind: "cup", quantity: 1 }] },
    ],
  };
  const world = theYard({
    comes,
    more: [{ ...iron, physics: { ...iron.physics, material: "iron" } } as never],
    held: { hammer: "ada" },
    map: { ...policy, entities: [...policy.entities, thing("hammer")] },
    facts: [{ subject: "visitor", fact: "mends", value: ["clay"] }],
  });
  const hit = async (targetId: string) => {
    const action = { kind: "hit", toolId: "hammer", targetId };
    expect(await world.act("ada", "visitor.use", { action })).toBe("confirmation-required");
    await world.act("ada", "visitor.use", { action, ...world.confirm() });
  };
  const lying = () =>
    world.state().entities.filter(({ made, damage }) => made || damage?.piece !== undefined);
  const names = () => lying().map(({ objectId }) => world.look()[objectId]?.[0]);

  const { made: cup } = await world.change("ada", {
    kind: "amount-make",
    recipeId: "cups",
    times: 1,
  });
  expect(names()).toEqual(["cup"]);
  await hit(cup);
  expect(names()).toEqual(["grit", "sherd", "sherd", "sherd"]);
  expect(lying().map(({ physics }) => physics?.mass)).toEqual([50, 150, 150, 150]);
  const pieces = lying().map(({ objectId }) => objectId);
  await world.act("ada", "visitor.mobility", { action: { kind: "drop", objectId: "logs" } });
  for (const objectId of pieces)
    await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId } });
  expect(await world.change("ada", { kind: "amount-make", recipeId: "rack", times: 1 })).toBe(
    "not-possible",
  );
  const [grit, whole, ...rest] = pieces;
  for (const materialId of [...rest, grit]) {
    const action = { kind: "mend", toolId: "hammer", targetId: whole, materialId };
    expect(await world.act("ada", "visitor.use", { action })).toBe("confirmation-required");
    await world.act("ada", "visitor.use", { action, ...world.confirm() });
  }
  // Its pieces were in Ada's hands, and so is the cup they are again.
  expect(lying()).toMatchObject([
    { objectId: cup, resource: { kind: "cup", quantity: 1 }, heldBy: { personaId: "ada" } },
  ]);
  await world.change("ada", { kind: "amount-make", recipeId: "rack", times: 1 });

  await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: "logs" } });
  const { made: ten } = await world.change("ada", {
    kind: "amount-make",
    recipeId: "cups",
    times: 10,
  });
  expect(total(world.state(), "cup")).toBe(10);
  await hit(ten);
  // Nine stay together as the group they were.
  expect(world.look()[ten]).toEqual(["cups", "Several cups."]);
  expect(world.state().entities.find(({ objectId }) => objectId === ten)?.resource).toEqual({
    kind: "cup",
    quantity: 9,
  });
  expect(total(world.state(), "cup")).toBe(9);
  const broken = lying().filter(({ damage }) => damage?.piece);
  expect(broken.reduce((sum, { physics }) => sum + physics!.mass, 0)).toBe(500);
});

it("lets one leave a group, tells how many a blow took, and lets it join again", async () => {
  const world = theYard();
  const { made } = await world.change("ada", { kind: "amount-single", objectId: "flock" });
  expect(world.look()[made]).toEqual(["Bramble", "One sheep, apart from the others."]);

  // A blow takes two of a group and says so; the group stands, two fewer.
  const strike = { toolId: "stick", targetId: "flock", use: "strike" };
  const { lost } = await world.act("ada", "visitor.use", strike);
  expect(lost).toEqual({ kind: "sheep", quantity: 2 });
  expect(total(world.state(), "sheep")).toBe(320);
  expect(world.look().flock).toEqual(["flock", "A flock. About twenty sheep."]);

  const flock = () => world.state().entities.find(({ objectId }) => objectId === "flock")!;
  expect(flock().useCondition).toBeUndefined();

  await world.change("ada", { kind: "amount-join", objectId: made, withObjectId: "flock" });
  expect(world.look()[made]).toBeUndefined();
  expect(flock().resource).toEqual({ kind: "sheep", quantity: 20 });
  // Prying takes as many as a blow and eating takes one; the group is neither broken nor eaten up.
  const pried = await world.act("ada", "visitor.use", { ...strike, use: "pry" });
  const eaten = await world.act("ada", "visitor.use", { ...strike, use: "consume" });
  expect([pried.lost, eaten.lost]).toEqual([
    { kind: "sheep", quantity: 2 },
    { kind: "sheep", quantity: 1 },
  ]);
  expect([flock().resource?.quantity, flock().useCondition]).toEqual([17, undefined]);
  // Eating the last one takes it from the count as well.
  const lamb = theYard({
    more: [heap("lamb", "sheep", 1) as Heap],
    map: {
      ...policy,
      entities: [...policy.entities, thing("lamb", { targetUses: USES, visitorUses: USES })],
    },
  });
  const eatLamb = { ...strike, targetId: "lamb", use: "consume" };
  expect(await lamb.act("ada", "visitor.use", eatLamb)).toBe("confirmation-required");
  expect((await lamb.act("ada", "visitor.use", { ...eatLamb, ...lamb.confirm() })).lost).toEqual({
    kind: "sheep",
    quantity: 1,
  });
  expect(lamb.state().entities.find(({ objectId }) => objectId === "lamb")).toMatchObject({
    resource: { quantity: 0 },
    useCondition: { consumed: true },
  });
  // On a lead, it is still on it after a blow.
  const led = theYard({
    more: [{ ...heap("herd", "sheep", 9), useCondition: { lead: "stick" } } as Heap],
    map: {
      ...policy,
      entities: [...policy.entities, thing("herd", { targetUses: USES, visitorUses: USES })],
    },
  });
  await led.act("ada", "visitor.use", { ...strike, targetId: "herd" });
  expect(led.state().entities.find(({ objectId }) => objectId === "herd")).toMatchObject({
    resource: { quantity: 7 },
    useCondition: { lead: "stick" },
  });
  // A flock is more than anyone can carry off.
  expect(
    await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: "flock" } }),
  ).toBe("too-much");
});

const offer = {
  kind: "trade-offer",
  to: "bob",
  give: "log",
  giveQuantity: 20,
  want: "coin",
  wantQuantity: 1,
};
const keeping = (scopeId: string, scopeType = "persona") =>
  ({
    ...policy,
    mobility: {
      ...policy.mobility!,
      bindings: [
        ...policy.mobility!.bindings,
        {
          policyId: "keeps",
          policyVersion: "1",
          scopeType,
          scopeId,
          rules: { give: "deny" },
        },
      ],
    },
  }) as VisitorMap;

/** What comes of Ada's offer when Bob accepts it, after what happens `before` he does. */
async function settle(yard: Yard, before?: (world: ReturnType<typeof theYard>) => Promise<void>) {
  const world = theYard(yard);
  const refused = await world.change("ada", offer);
  const { tradeId } = world.state().trades![0] ?? {};
  if (tradeId === undefined) return refused;
  await before?.(world);
  const outcome = await world.change("bob", { kind: "trade-accept", tradeId });
  return typeof outcome === "string" ? outcome : [world.hands("ada"), world.hands("bob")];
}

it("trades only the goods an offer names", async () => {
  expect(await settle({})).toEqual([["1 coin"], ["20 logs", "11 coins"]]);
  // Ada puts the offered logs down, and the offer lapses: as many others in hand are not what it named.
  const outcome = settle({ more: [heap("others", "log", 20)] }, async ({ act, hands }) => {
    await act("ada", "visitor.mobility", { action: { kind: "drop", objectId: "logs" } });
    await act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: "others" } });
    expect(hands("ada")).toEqual(["20 logs"]);
  });
  expect(await outcome).toBe("unknown-offer");
});

it("lets a visitor decline what comes in amounts, and nothing moves", async () => {
  const { change, state, hands } = theYard();
  const before = [hands("ada"), hands("bob")];
  await change("ada", offer);
  const { tradeId } = state().trades![0]!;
  expect(await change("ada", { kind: "trade-decline", tradeId })).toBe("not-yours");
  await change("bob", { kind: "trade-decline", tradeId });
  expect(state().trades).toEqual([]);
  expect([hands("ada"), hands("bob")]).toEqual(before);
});

it("lets nobody trade away what they may not give, on either side", async () => {
  expect(await settle({ map: keeping("ada") })).toBe("policy-denied");
  expect(await settle({ map: keeping("bob") })).toBe("policy-denied");
  // Nor a part of a heap that may not be given: one coin of Bob's twelve, six of Ada's twenty logs.
  expect(await settle({ map: keeping("purse", "object") })).toBe("policy-denied");
  const { change } = theYard({ map: keeping("logs", "object") });
  expect(await change("ada", { ...offer, giveQuantity: 6 })).toBe("policy-denied");
});

it("weighs what a trade brings by the strength the pack's facts declare", async () => {
  // Bob has five kilos of logs already, and is too weak for ten more.
  const facts = [{ subject: "visitor", fact: "strength", value: "weak" }];
  const laden = { more: [heap("timber", "log", 10)], held: { timber: "bob" } } as const;
  expect(await settle(laden)).toEqual([["1 coin"], ["20 logs", "11 coins", "10 logs"]]);
  expect(await settle({ ...laden, facts })).toBe("too-much");
});

it("makes no more things than a world has room for, both sides of a trade counted", async () => {
  const made = (count: number): Heap[] =>
    Array.from({ length: count }, (_, at) => ({ ...heap(`part-${at}`, "coin", 1), made: true }));
  const part = { ...offer, giveQuantity: 6, wantQuantity: 5 };
  for (const [more, outcome] of [
    [made(1022), "traded"],
    [made(1023), "short"],
  ] as const) {
    const world = theYard({ more });
    await world.change("ada", part);
    const { tradeId } = world.state().trades![0]!;
    const accepted = await world.change("bob", { kind: "trade-accept", tradeId });
    expect(typeof accepted === "string" ? accepted : "traded").toBe(outcome);
  }
});

it("divides nothing more in a world full of the pack's own things", async () => {
  const full = Array.from({ length: 12_800 - 5 }, (_, at) => heap(`stone-${at}`, "coin", 1));
  const divide = { kind: "amount-divide", objectId: "logs", quantity: 8 };
  expect(await theYard({ more: full }).change("ada", divide)).toBe("not-possible");
});

it("takes nothing out of what is fixed in place", async () => {
  const stock = { ...heap("stock", "log", 12), archetypeId: "stockpile@1" };
  const { change, hands } = theYard({ more: [stock] });
  for (const act of [
    { kind: "amount-join", objectId: "stock", withObjectId: "logs" },
    { kind: "amount-divide", objectId: "stock", quantity: 5 },
  ])
    expect(await change("ada", act)).toBe("anchored");
  await change("ada", { kind: "amount-divide", objectId: "logs", quantity: 8 });
  await change("ada", { kind: "amount-join", objectId: "logs", withObjectId: "stock" });
  expect(hands("ada")).toEqual(["8 logs", "0 logs"]);
});

it("distinguishes claiming from carrying the same loose thing in the listed offers", async () => {
  const offers = await theYard().menu("ada");
  const target = { objectId: "flock" };
  expect(offers).toContainEqual(
    expect.objectContaining({
      act: { kind: "own-claim", ...target },
      hint: "claim ownership only, the thing stays where it is",
    }),
  );
  expect(offers).toContainEqual(
    expect.objectContaining({
      act: { kind: "pickup", ...target },
      hint: "take the thing so it is carried with you",
    }),
  );
});

it("limits referee descriptions to what Ada can see however she names the strike", async () => {
  const toolId = "visitor-object-6";
  const targetId = "visitor-object-2";
  for (const dark of [true, false]) {
    const map: VisitorMap = {
      ...policy,
      spaces: policy.spaces.map((space) => ({ ...space, dark })),
      entities: [
        ...policy.entities.map((item) =>
          item.id === "flock"
            ? { ...item, discoverBy: "touch" as const, description: "White wool." }
            : item,
        ),
        thing("club", { toolUses: USES, discoverBy: "touch", description: "Red paint." }),
      ],
    };
    const { act } = theYard({ map, more: [heap("club", "log", 1)] });
    await act("ada", "visitor.sense", { action: { kind: "touch" } });
    const ask = async (names: object) => {
      try {
        const result = await act("ada", "visitor.referee", { action: "Drive them off", ...names });
        throw new Error(`Expected a referee request, got ${JSON.stringify(result)}`);
      } catch (error) {
        if (!(error instanceof RefereePrepared)) throw error;
        const { request } = error.prepared;
        if (dark) expect(JSON.stringify(request)).not.toMatch(/White wool|Red paint/u);
        return request;
      }
    };
    const club = dark ? "You cannot see it." : "Red paint.";
    const flock = dark ? "You cannot see it." : "White wool.";
    const tool = `club: ${club}`;
    const target = `flock: ${flock}`;
    expect(await ask({ toolId, targetId })).toMatchObject({ tool, target });
    const free = await ask({});
    for (const request of [await ask({ toolId }), await ask({ targetId }), free]) {
      expect(request).toMatchObject({
        objects: expect.arrayContaining([
          { id: toolId, description: tool },
          { id: targetId, description: target },
        ]),
      });
    }
    expect(free.menu?.things).toEqual(
      expect.arrayContaining([
        { id: toolId, name: "club", description: club },
        { id: targetId, name: "flock", description: flock },
      ]),
    );
  }
});

it("replays from the public journal how many a referee's blow took", () => {
  const named = withAmounts(policy, amounts, start);
  const visitor = {
    personaId: "ada" as WorldPersonaId,
    principalId: "ada-player" as PrincipalId,
    spaceId: yard,
    senses: emptyVisitorSenses,
  };
  const context = { visitor, policy: named, current: { state: start, possessions: [] } };
  const pair = { toolId: "stick" as ObjectId, targetId: "flock" as ObjectId };
  const call = { alias: "judge", callId: "call", action: "Drive the flock off" };
  const prepared = prepareVisitorReferee(context, call, pair);
  if (!prepared.ok) throw new Error(prepared.reason);
  const { action: _action, tenantId, worldId, principalId, personaId } = prepared.request;
  const attribution = { tenantId, worldId, principalId, personaId, actorId: null };
  const record = {
    alias: "judge",
    callId: "call",
    decision: "primary",
    attempts: [],
    costMicrousd: null,
    attribution: { ...attribution, audience: { kind: "space", id: yard } },
  };
  const reply = {
    status: "completed",
    record,
    value: { proposal: { kind: "mark", grade: 1 } },
  } as const;
  const settled = settleVisitorReferee(context, prepared, reply, "blow" as EventId);
  const { effect, outcome } = publicVisitorRefereePayload(settled);
  expect(outcome).toMatchObject({
    reason: "The blow took 2 of them.",
    lost: { kind: "sheep", quantity: 2 },
  });
  expect(total(settled.state, "sheep")).toBe(320);
  expect(replayRecordedReferee(start, effect)).toEqual(settled.state);
});

it("lists for a player's own words only what the engine would allow, and counts for nobody else", async () => {
  // Three lots of logs lie alike: two stand for them all, so a room full of them stays a short list.
  const lots = ["lot", "lot-2", "lot-3"].map((id) => ({
    ...heap(id, "log", 7),
    made: true as const,
  }));
  const world = theYard({ more: [...lots, heap("bells", "bell", 3)], held: { bells: "bob" } });
  const any = Number.MAX_SAFE_INTEGER;
  // What lies loose is counted for nobody, so neither its name nor the most of it says how many.
  const loose = (name: string, ...others: string[]) => [
    [`divide some off from ${name}`, any],
    [`single one out from ${name}, to stand apart as an individual`],
    ...others.map((other) => [`put all of ${name} in with ${other}`]),
  ];
  const herds = [...loose("crowd", "flock"), ...loose("flock", "crowd")];
  expect(await world.offers("ada")).toEqual([
    ...herds,
    ["divide some off from logs (20 logs)", 19],
    ["single one out from logs (20 logs), to stand apart as an individual"],
    ["put all of logs (20 logs) in with logs"],
    ["put all of logs (20 logs) in with logs"],
    ["give some of logs (20 logs) to bob", 20],
    ...loose("logs", "logs (20 logs)", "logs"),
    ...loose("logs", "logs (20 logs)", "logs"),
    ["make A fence from what you hold", 6],
    ["offer bob some of your logs for some coins", 20, any],
    ["offer bob some of your logs for some bells", 20, any],
    ["offer bob stick for some coins", any],
    ["offer bob stick for some bells", any],
  ]);

  await world.change("ada", { ...offer, giveQuantity: 6 });
  expect(await world.offers("bob")).toEqual([
    ...herds,
    ...loose("logs", "logs"),
    ...loose("logs", "logs"),
    ["divide some off from purse (12 coins)", 11],
    ["single one out from purse (12 coins), to stand apart as an individual"],
    ["give some of purse (12 coins) to ada", 12],
    ["offer ada some of your coins for some logs", 12, any],
    // Bells are never split up, so they are offered all together or not at all.
    ["offer ada all of your bells for some logs", any],
    ["accept the offer of 6 logs for 1 coin from ada"],
    ["decline the offer of 6 logs for 1 coin from ada"],
  ]);
});

it("finds the most of an amount with the same work whatever the count, and it is the most", async () => {
  const menu = async (count: number, map: VisitorMap = policy) => {
    let read = 0;
    const mobility = {
      ...map.mobility!,
      get archetypes() {
        read += 1;
        return policy.mobility!.archetypes;
      },
    };
    const facts = [
      { subject: "hoard", fact: "moves", value: "rolled" },
      { subject: "visitor", fact: "hands", value: 4 },
    ];
    const entities = [...map.entities, thing("hoard")];
    const more = [heap("hoard", "log", count)];
    const yard = {
      more,
      held: { hoard: "ada" },
      facts,
      map: { ...map, entities, mobility },
    } as const;
    const offers = await theYard(yard).offers("ada");
    const most = Object.fromEntries(
      offers.flatMap(([says, asked]) =>
        /^(divide|give) .*hoard|^make/u.test(String(says))
          ? [[String(says).split(" ")[0], asked]]
          : [],
      ),
    );
    return { read, most, yard };
  };
  const { carrying: _none, ...freely } = policy;
  const [few, many] = [await menu(60, freely), await menu(20_000_000, freely)];
  expect(few.most).toEqual({ divide: 59, give: 60, make: 26 });
  expect(many.most).toEqual({ divide: 19_999_999, give: 20_000_000, make: 6_666_673 });
  expect(few.read).toBeGreaterThan(0);
  expect(many.read).toBe(few.read);

  // Logs that roll are felt at a quarter and those divided off whole: ten kilos and five, beside ten.
  const { most, yard } = await menu(60);
  expect(most).toEqual({ divide: 20, give: 60, make: 26 });
  const divide = { kind: "amount-divide", objectId: "hoard", quantity: 21 };
  expect(await theYard(yard).change("ada", divide)).toBe("too-much");
  expect(await theYard(yard).change("ada", { ...divide, quantity: 20 })).toHaveProperty("made");
});

it("calls split, manufactured and traded goods back from their new hands", async () => {
  const world = theYard();
  const move = (who: "ada" | "bob", kind: string, objectId: string) =>
    world.act(who, "visitor.mobility", { action: { kind, objectId } });
  const check = async (objectId: string) => {
    expect(await move("bob", "recall", objectId)).toBeTypeOf("object");
    const thing = world.state().entities.find((e) => e.objectId === objectId);
    expect(thing?.heldBy).toBeUndefined();
    expect(thing?.spaceId).toBe("yard");
  };
  const split = await world.change("ada", { kind: "amount-divide", objectId: "logs", quantity: 2 });
  await check(split.made);
  const made = await world.change("ada", { kind: "amount-make", recipeId: "fence", times: 1 });
  expect(await move("ada", "pickup", made.made)).toBeTypeOf("object");
  expect(await move("bob", "recall", made.made)).toBe("unavailable");
  expect(
    await world.change("ada", { kind: "own-allow", objectId: made.made, to: "bob" }),
  ).toBeTypeOf("object");
  await check(made.made);
  await world.change("ada", { ...offer, giveQuantity: 1 });
  await world.change("bob", { kind: "trade-accept", tradeId: world.state().trades![0]!.tradeId });
  const coin = world.state().entities.find((e) => e.resource?.kind === "coin" && e.made)!;
  expect(coin.carriage?.last).toBe("ada");

  expect(await move("bob", "recall", coin.objectId)).toBe("unavailable");
  expect(
    await world.change("ada", { kind: "own-allow", objectId: coin.objectId, to: "bob" }),
  ).toBeTypeOf("object");
  await check(coin.objectId);
});

it("remembers a hidden trade receipt and can divide it", async () => {
  const map = {
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === "logs" ? { ...item, discoverBy: "touch" as const } : item,
    ),
  };
  const world = theYard({ map });
  expect(await world.change("ada", offer)).toBeTypeOf("object");
  expect(
    await world.change("bob", { kind: "trade-accept", tradeId: world.state().trades![0]!.tradeId }),
  ).toBeTypeOf("object");
  expect(world.state().visitors!.map((b) => b.discoveries)).toEqual([[], ["logs"]]);
  expect(
    await world.change("bob", { kind: "amount-divide", objectId: "logs", quantity: 2 }),
  ).toHaveProperty("made");
});

it("limits counting in darkness to a body with touch", async () => {
  for (const touch of [true, false]) {
    const map: VisitorMap = {
      ...policy,
      spaces: policy.spaces.map((room) => ({ ...room, dark: true })),
      bodySenses: touch ? ["touch"] : ["sight"],
    };
    const world = theYard({ map });
    const state = world.state();
    const body = state.visitors![0]!;
    const here = {
      personaId: body.personaId,
      spaceId: yard,
      senses: sensesOf(visitorsOf(state), body),
    };
    const counts = countedAmounts(
      { amounts },
      { state, possessions: world.possessions() },
      body.personaId,
      (thing) => countedHandle(map, state, here, thing),
    );
    expect(counts).toEqual(touch ? [{ id: "logs", count: 20, unit: "logs" }] : []);
    const action = { kind: "amount-divide", objectId: "logs", quantity: 21 };
    await world.change("ada", action);
    expect(world.refusal()).toMatchObject({
      reason: "Take a whole number, and fewer than there are.",
    });
    const menu = await world.menu("ada");
    const divide = menu.find(({ act }) => act.kind === "amount-divide")!;
    expect(divide.says).toBe(
      touch ? "divide some off from logs (20 logs)" : "divide some off from logs",
    );
    const questions = operandQuestions(divide, "divide all");
    expect(Object.keys(questions)).toHaveLength(touch ? 2 : 16);
    const tooMany = Object.fromEntries(
      Object.entries(questions).map(([key, question]) => [
        key,
        "longer" in question.options ? "longer" : "0",
      ]),
    );
    expect(operandsOf(divide, "divide 10000000000000000", tooMany)).toEqual({
      over: [`how many they divide off, ${touch ? 19 : Number.MAX_SAFE_INTEGER} at most`],
    });
    expect(JSON.stringify(questions).includes("19 when they mean all")).toBe(touch);
    for (const [kind, field, limit] of [
      ["amount-divide", "quantity", 19],
      ["amount-give", "quantity", 20],
      ["amount-make", "times", 6],
      ["trade-offer", "giveQuantity", 20],
    ] as const) {
      const offer = menu.find(({ act, asks }) => act.kind === kind && asks?.[field]);
      expect(offer?.asks?.[field]).toMatchObject({ most: touch ? limit : Number.MAX_SAFE_INTEGER });
    }
    expect(await world.change("ada", { ...action, quantity: 4 })).toHaveProperty("made");
  }
});

it("keeps preflight quantities out of resident trade choices", async () => {
  const menu = await theYard().menu("ada");
  const trade = menu.find(({ act, asks }) => act.kind === "trade-offer" && asks?.giveQuantity)!;
  expect([...bound(trade, "")].map(({ says }) => says)).toEqual([
    "offer bob some of your logs for some coins",
  ]);
  const divide = menu.find(({ act }) => act.kind === "amount-divide" && act.objectId === "logs")!;
  expect(bound(divide, "").next().value?.says).toBe(
    "divide some off from logs (20 logs) (quantity 1)",
  );
});

it("reads mixed digit answers for explicit and omitted amounts", async () => {
  const menu = await theYard().menu("ada");
  const divide = menu.find(({ act }) => act.kind === "amount-divide" && act.objectId === "logs")!;
  expect(operandsOf(divide, "divide two", { a0_0: "2", a0_1: "none" })).toMatchObject({
    given: { quantity: 2 },
  });
  expect(operandsOf(divide, "divide", { a0_0: "none", a0_1: "0" })).toMatchObject({
    given: { quantity: 1 },
  });
  expect(operandsOf(divide, "divide zero", { a0_0: "0", a0_1: "0" })).toHaveProperty("missing");
});
