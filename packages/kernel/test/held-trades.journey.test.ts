// test-tier: 0
// test-seconds: 1
// test-claim: Players and residents, in any pairing, trade any whole thing or amount they hold as one
//   conserved event or not at all, and an offer ends by the world's time or once its goods are gone.
//   Players need a living body here to agree to deliveries in either role.
//   Residents propose deliveries, answer by policy, keep promised stock back and give it in the room.
//   Both residents learn of lapsed offers. Trade and division count committed hands as pickup does.

import type { ObjectId, SimTimeMs, WorldPersonaId } from "@clockgrove/contracts";
import {
  answerDelivery,
  applyDeliveryFact,
  applyGameFact,
  createWorldState,
  decodeWorldScenario,
  endPlotClaim,
  type Holder,
  OFFER_STANDS_MS,
  offerDelivery,
  parseDeliveryFact,
  parseVisitorAmountFact,
  reduceWorldEvent,
  splitIntoPlaces,
  type TradeSide,
  validateTradingPolicy,
  visitorKey,
  type WorldState,
  withDeliveries,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  applyVisitorAmountFact,
  applyVisitorTradeFact,
  decideVisitorTrade,
  LiveWorld,
  type VisitorTradeAction,
  type VisitorTradeDecision,
  worldPerceptions,
} from "../src/index.js";
import { possessionOf } from "../src/visitor/bodies.js";
import { decideVisitorAmount, mostVisitorAmount } from "../src/visitor/families/amounts.js";
import { decideDelivery } from "../src/visitor/families/deliveries.js";
import { emptyVisitorSenses } from "../src/visitor/knowledge.js";
import { decideVisitorMobility } from "../src/visitor/mobility.js";
import type { InstalledMap } from "../src/visitor/possessions.js";
import { executeWorldKernel } from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import { advanceInput } from "./environment.scenario.js";
import { scenarioInput, scenarios, stateHash } from "./weather-needs.scenario.js";

const decoded = decodeWorldScenario(scenarios.weather, await stateHash(scenarios.weather));
const body = decoded.initialState.entities.find(({ objectId }) => objectId === "subject")!;
const amount = (kind: string) => ({ kind, one: kind, many: `${kind}s`, mass: 1, splits: true });
const policy = {
  ...decoded.pack.policy,
  trading: { schemaVersion: 1 as const },
  amounts: {
    schemaVersion: 1 as const,
    kinds: [amount("coin"), amount("log")].map((kind) => ({
      ...kind,
      archetypeId: body.archetypeId,
    })),
  },
} as typeof decoded.pack.policy;
const resident = (id: string): Holder => ({ kind: "character", objectId: id as ObjectId });
const player = (id: string): Holder => ({ kind: "persona", personaId: id as WorldPersonaId });

/** A room where `from` holds a drum and twenty logs, and `to` a hat and twelve coins. */
async function roomOf(
  from: Holder,
  to: Holder,
  rules?: NonNullable<typeof policy.trading>["deliveryRules"],
) {
  const near = { archetypeId: body.archetypeId, spaceId: body.spaceId, pose: body.pose };
  const thing = (objectId: string, heldBy: Holder, resource?: object) => ({
    ...{ objectId, heldBy, ...near },
    ...(resource && { resource, containment: { kind: "object", capacity: 1 } }),
  });
  const state = createWorldState({
    ...decoded.initialState,
    trades: [],
    entities: [
      ...decoded.initialState.entities,
      { objectId: "peer", ...near, actor: body.actor! },
      thing("drum", from),
      thing("hat", to),
      thing("logs", from, { kind: "log", quantity: 20 }),
      thing("coins", to, { kind: "coin", quantity: 12 }),
    ].toSorted((a, b) => (a.objectId < b.objectId ? -1 : 1)),
  } as never);
  const pack = {
    ...decoded.pack,
    policy: rules
      ? { ...policy, trading: { schemaVersion: 1 as const, deliveryRules: rules } }
      : policy,
  };
  return {
    state,
    input: await scenarioInput(undefined, 0, 32, {}, 32, { pack, initialState: state }),
  };
}
type Room = Awaited<ReturnType<typeof roomOf>>;

const holderOf = (state: WorldState, id: string) =>
  state.entities.find(({ objectId }) => objectId === id)?.heldBy;
/** What `who` holds: each whole thing, and how many of each kind. */
const inHand = (state: WorldState, who: Holder) =>
  state.entities
    .filter(({ heldBy }) => JSON.stringify(heldBy) === JSON.stringify(who))
    .map(({ objectId, resource }) =>
      resource ? `${resource.quantity} ${resource.kind}` : objectId,
    )
    .sort();

/** One act on a trade by whoever `who` is, each through their own path, and the events it made. */
function act({ input }: Room, state: WorldState, who: Holder, act: object, live?: LiveWorld) {
  if (who.kind === "persona") {
    const visitor = { personaId: who.personaId, spaceId: body.spaceId };
    const decided: VisitorTradeDecision = decideVisitorTrade(
      policy,
      state,
      visitor,
      act as VisitorTradeAction,
    );
    if (!decided.ok) return { refused: decided.code };
    expect(applyVisitorTradeFact(state, decided.fact)).toEqual(decided.state);
    return { state: decided.state, events: [decided.fact.action], fact: decided.fact };
  }
  const { kind, ...fields } = act as { kind: string };
  const attribution = { ...input.attribution, effectiveActorId: who.objectId };
  const { authorityDecisionId: _authority, ...intent } = attribution;
  const from = {
    ...input,
    attribution,
    partition: { ...input.partition, state, revision: state.revision },
  };
  const made = containmentInput(
    from as never,
    kind.replace("-", ".") as never,
    { schemaVersion: 1, actorId: who.objectId, ...fields } as never,
  );
  const command = { ...(made.input as { command: object }).command, attribution: intent };
  const outcome = executeWorldKernel({ ...made, input: { ...made.input, command } } as never, {
    mode: "test",
    ...(live && { live }),
  });
  if (!outcome.ok) return { refused: outcome.error.check };
  const { events, state: next } = outcome.result;
  expect(events.reduce(reduceWorldEvent, state)).toEqual(next);
  return { state: next, events: events.map(({ type }) => type), told: events };
}

/** `from`'s offer to `to`, as each kind of person makes one. */
function offered(room: Room, from: Holder, to: Holder, give: TradeSide, want: TradeSide) {
  const named = (side: TradeSide) => ("kind" in side ? side.kind : side.objectId);
  const id = to.kind === "persona" ? to.personaId : to.objectId;
  return act(
    room,
    room.state,
    from,
    from.kind === "persona"
      ? {
          ...{ kind: "trade-offer", to: id, give: named(give), want: named(want) },
          ...("kind" in give && { giveQuantity: give.quantity }),
          ...("kind" in want && { wantQuantity: want.quantity }),
        }
      : {
          ...{ kind: "trade-offer", tradeId: "swap", give, want },
          ...(to.kind === "persona" ? { toPersonaId: id } : { toActorId: id }),
        },
  );
}

const [ANN, PEER] = [resident("subject"), resident("peer")];
const [ADA, BEN] = [player("ada"), player("ben")];
const DRUM = { objectId: "drum" };
const HAT = { objectId: "hat" };
const LOGS = { objectId: "logs", kind: "log", quantity: 8 };
const COINS = { objectId: "coins", kind: "coin", quantity: 5 };
const PAIRS = [
  ["a player and a player", ADA, BEN],
  ["a player and a resident", ADA, PEER],
  ["a resident and a player", ANN, BEN],
  ["two residents", ANN, PEER],
] as const;
const SIDES = [
  [DRUM, HAT, ["20 log", "hat"], ["12 coin", "drum"]],
  [DRUM, COINS, ["20 log", "5 coin"], ["7 coin", "drum", "hat"]],
  [LOGS, HAT, ["12 log", "drum", "hat"], ["12 coin", "8 log"]],
  [LOGS, COINS, ["12 log", "5 coin", "drum"], ["7 coin", "8 log", "hat"]],
] as const;

it.each(PAIRS)("trades any held thing or amount between %s", async (_pair, from, to) => {
  const room = await roomOf(from, to);
  const before = [inHand(room.state, from), inHand(room.state, to)];
  const accept = { kind: "trade-accept" };
  for (const [give, want, mine, theirs] of SIDES) {
    const made = offered(room, from, to, give, want);
    // Nothing moves until it is accepted.
    expect([inHand(made.state!, from), inHand(made.state!, to)]).toEqual(before);
    const { tradeId } = made.state!.trades![0]!;
    const settled = act(room, made.state!, to, { ...accept, tradeId });
    expect(settled.events).toEqual([to.kind === "persona" ? "trade-accept" : "trade.settled"]);
    // The two lists together hold every thing, and twenty logs and twelve coins, as before.
    expect([inHand(settled.state!, from), inHand(settled.state!, to)]).toEqual([mine, theirs]);
    expect(settled.state!.trades).toEqual([]);

    // With one side short of what was named, neither side moves.
    const short = createWorldState({
      ...made.state!,
      entities: made.state!.entities.map((entity) =>
        entity.objectId === want.objectId
          ? {
              ...entity,
              ...("kind" in want
                ? { resource: { kind: "coin", quantity: 4 } }
                : { heldBy: undefined }),
            }
          : entity,
      ),
    } as never);
    expect(act(room, short, to, { ...accept, tradeId })).toEqual({
      refused: to.kind === "persona" ? "short" : expect.stringMatching(/^trade\./u),
    });
  }
});

/** Time passing to `to`, as the world's own clock passes it. */
function pass({ input }: Room, state: WorldState, to: SimTimeMs) {
  const world = { template: input, state, schedules: input.schedules };
  const outcome = executeWorldKernel(advanceInput(world as never, "pass", to), { mode: "test" });
  if (!outcome.ok) throw new Error(`${outcome.error.path} ${outcome.error.check}`);
  return outcome.result;
}

it("ends an offer when its day is up or its goods are gone, and both residents are told", async () => {
  const room = await roomOf(ANN, PEER);
  const made = offered(room, ANN, PEER, DRUM, HAT) as { state: WorldState };
  const [open] = made.state.trades!;
  const { tradeId } = open!;
  expect(open!.deadline).toBe(room.state.simulationTime + OFFER_STANDS_MS);
  // The rest of its day is short here, so that no time is spent on the people's own needs.
  const deadline = (room.state.simulationTime + 1_000n) as SimTimeMs;
  const state = createWorldState({ ...made.state, trades: [{ ...open!, deadline }] });
  const early = pass(room, state, (deadline - 1n) as SimTimeMs);
  expect(early.state.trades).toHaveLength(1);
  const ended = (result: typeof early) =>
    result.events.flatMap(({ type, simulationTime, payload }) =>
      type === "trade.lapsed" ? [{ simulationTime, payload }] : [],
    );
  expect(ended(early)).toEqual([]);
  const lapse = { tradeId, from: ANN, to: PEER, give: DRUM, want: HAT };
  const late = pass(room, state, deadline);
  expect(ended(late)).toEqual([
    { simulationTime: deadline, payload: { ...lapse, reason: "time" } },
  ]);
  expect(late.state.trades).toEqual([]);
  // Both are told of it, wherever they are, and remember it.
  const senses = { policyVersion: "1", actors: ["peer", "subject"], modalities: {} };
  const happened = late.events.map((kernelEvent, at) => ({
    ...{ eventId: `event-${at}`, commandId: "pass", kernelEvent },
  }));
  const told = worldPerceptions(state, happened as never, senses as never);
  const remembered = told.filter(({ draft }) => draft.type === "EpisodeRecorded");
  expect(remembered.map(({ draft }) => [draft.actorId, draft.payload])).toMatchObject([
    ["peer", { sourceEventType: "trade.lapsed" }],
    ["subject", { sourceEventType: "trade.lapsed" }],
  ]);
  expect(holderOf(late.state, "drum")).toEqual(ANN);

  // Put down, the drum can no longer be handed over: the offer ends at once.
  const dropped = createWorldState({
    ...state,
    entities: state.entities.map(({ heldBy, ...entity }) =>
      entity.objectId === "drum" ? entity : { ...entity, ...(heldBy && { heldBy }) },
    ),
  } as never);
  const soon = (dropped.simulationTime + 1n) as SimTimeMs;
  expect(ended(pass(room, dropped, soon))).toEqual([
    { simulationTime: dropped.simulationTime, payload: { ...lapse, reason: "goods" } },
  ]);
});

it("leaves nobody wearing what they handed over", async () => {
  const [room, beside] = [await roomOf(ADA, BEN), await roomOf(ADA, PEER)];
  const none = { hunger: 0, thirst: 0, wetness: 0, health: 10_000 };
  const rest = { hungerRemainder: 0n, thirstRemainder: 0n, wetnessRemainder: 0n };
  const needs = { ...none, ...rest, healthRemainder: 0n, integratedAt: room.state.simulationTime };
  const ada = {
    ...{ principalId: "ada", worldMembershipId: "ada-member", personaId: "ada" },
    ...{ spaceId: body.spaceId, placedBy: "joined", turn: 1, discoveries: [], crossings: [] },
    needs: { ...needs, worn: ["drum"] },
  };
  const dressed = { ...room, state: having(room.state, [], { visitors: [ada] }) };
  const made = offered(dressed, ADA, BEN, DRUM, HAT) as { state: WorldState };
  const { tradeId } = made.state.trades![0]!;
  const settled = act(dressed, made.state, BEN, { kind: "trade-accept", tradeId });
  expect(settled.state!.visitors![0]!.needs!.worn).toEqual([]);
  // Nor when a resident takes it, in a world kept in rows as in a whole one, live and in replay.
  const swapped = offered(
    { ...beside, state: having(beside.state, [], { visitors: [ada] }) },
    ...([ADA, PEER, DRUM, HAT] as const),
  ) as { state: WorldState };
  const taken = { kind: "trade-accept", tradeId: swapped.state.trades![0]!.tradeId };
  const live = LiveWorld.from(swapped.state);
  const { told } = act(beside, live.state, PEER, taken, live);
  const replayed = LiveWorld.from(swapped.state);
  for (const event of told!) replayed.replay(event);
  for (const { state } of [live, replayed]) {
    expect(holderOf(state, "drum")).toEqual(PEER);
    expect(state.visitors![0]!.needs!.worn).toEqual([]);
  }
});

/** The one room, where anything may be carried and given. */
const CARRYING = {
  ...{ spaces: [], entities: [] },
  spaceDefinitions: [{ id: body.spaceId, frame: body.pose, boundary: { portals: [] } }],
  mobility: {
    acceptsGifts: [],
    archetypes: [{ id: body.archetypeId.split("@")[0]!, mobility: "world" }],
    bindings: [
      {
        ...{ policyId: "carry", policyVersion: "1", scopeId: "here", scopeType: "world" },
        rules: { drop: "allow", give: "allow", moveWithinSpace: "allow", pickup: "allow" },
      },
    ],
  },
};

it("keeps a thing tied to another out of a trade until it is untied", async () => {
  const room = await roomOf(ADA, BEN);
  const map = {
    ...CARRYING,
    fastenings: [
      { id: "cord", kind: "chain", on: { entityId: "drum" }, to: "logs", fastened: true },
    ],
  } as never;
  const visitor = (personaId: string) => ({ personaId, spaceId: body.spaceId, policy: map });
  const untied = createWorldState({
    ...room.state,
    fastenings: { latches: { cord: "open" }, braces: [] },
  });
  const swap = { kind: "trade-offer", to: "ben", give: "drum", want: "hat" } as const;
  const tied = { ok: false, code: "policy-denied" };
  expect(decideVisitorTrade(policy, room.state, visitor("ada"), swap)).toMatchObject(tied);
  const made = decideVisitorTrade(policy, untied, visitor("ada"), swap);
  if (!made.ok) throw new Error(made.reason);
  // Tied again once offered, it is not handed over; untied, it is.
  const accept = { kind: "trade-accept", tradeId: made.state.trades![0]!.tradeId } as const;
  const again = createWorldState({ ...made.state, fastenings: { latches: {}, braces: [] } });
  expect(decideVisitorTrade(policy, again, visitor("ben"), accept)).toMatchObject(tied);
  const settled = decideVisitorTrade(policy, made.state, visitor("ben"), accept);
  expect(settled.ok && holderOf(settled.state, "drum")).toEqual(BEN);
});

/** `state` with `more` in it, and `changed` for what it already had. */
const having = (state: WorldState, more: readonly object[], changed: object = {}) =>
  createWorldState({
    ...state,
    entities: [...state.entities, ...more].toSorted((a, b) =>
      (a as { objectId: string }).objectId < (b as { objectId: string }).objectId ? -1 : 1,
    ),
    ...changed,
  } as never);
const near = { archetypeId: body.archetypeId, spaceId: body.spaceId, pose: body.pose };
const ownedBy = (owner: Holder) => ({ ownership: { owner, by: "claim", since: 0n } });
/** A store of `kind` on a resident, as they carry their food and water. */
const store = (objectId: string, containerId: string, kind: string, quantity: number) => ({
  ...{ objectId, ...near, resource: { kind, quantity } },
  containment: { kind: "object", capacity: 50, containerId },
});
const stores = [
  store("ann-food", "subject", "food", 9),
  store("ann-water", "subject", "water", 1),
  store("peer-food", "peer", "food", 1),
  store("peer-water", "peer", "water", 9),
];
/** `state` with both residents carrying their stores. */
const storing = (state: WorldState) =>
  having(
    createWorldState({
      ...state,
      entities: state.entities.map((entity) =>
        entity.actor ? { ...entity, containment: { kind: "object", capacity: 100 } } : entity,
      ),
    } as never),
    stores,
  );
const holds = (state: WorldState, id: string) =>
  state.entities.find(({ objectId }) => objectId === id)?.resource?.quantity;
const FOOD = { objectId: "ann-food", kind: "food", quantity: 4 };
const WATER = { objectId: "peer-water", kind: "water", quantity: 3 };

it.each([
  [
    "fastened",
    "Not all of that is yours to do as you like with, and whoever it belongs to has not said you may.",
  ],
  ["open", "Cup belongs to another player, who has not said you may. You could ask them first."],
] as const)(
  "names bag contents only when visible in gifts, offers and acceptance (%s)",
  async (lid, reason) => {
    const room = await roomOf(ADA, BEN);
    const map = {
      ...CARRYING,
      consent: true,
      entities: [
        { id: "bag", name: "Bag", description: "A bag" },
        { id: "cup", name: "Cup", description: "A cup" },
      ],
      mobility: {
        ...CARRYING.mobility,
        // The actual latch overrides the archetype in either direction.
        archetypes: [{ ...CARRYING.mobility.archetypes[0], container: { open: lid !== "open" } }],
      },
      fastenings: [{ id: "strap", kind: "latch", on: { entityId: "bag" }, withstands: 5 }],
    } as unknown as InstalledMap;
    const state = having(
      room.state,
      [
        {
          ...near,
          objectId: "bag",
          heldBy: ADA,
          ...ownedBy(ADA),
          containment: { kind: "object", capacity: 1 },
        },
        {
          ...near,
          objectId: "cup",
          ...ownedBy(player("cy")),
          containment: { kind: "object", capacity: 1, containerId: "bag" },
        },
      ],
      { fastenings: { latches: { strap: lid }, braces: [] } },
    );
    const ada = {
      personaId: "ada" as WorldPersonaId,
      spaceId: body.spaceId,
      roles: [],
      senses: emptyVisitorSenses,
      presentPersonas: ["ben" as WorldPersonaId],
      policy: map,
    };
    const gift = decideVisitorMobility(
      map,
      { state, possessions: state.entities.flatMap(possessionOf) },
      ada,
      { kind: "give", objectId: "bag" as ObjectId, recipient: BEN },
    );
    const offer = decideVisitorTrade(policy, state, ada, {
      kind: "trade-offer",
      to: "ben",
      give: "bag",
      want: "hat",
    });
    const counter = decideVisitorTrade(
      policy,
      state,
      { personaId: "ben", spaceId: body.spaceId, policy: map },
      { kind: "trade-offer", to: "ada", give: "hat", want: "bag" },
    );
    if (!counter.ok) throw new Error(counter.reason);
    const accept = decideVisitorTrade(policy, counter.state, ada, {
      kind: "trade-accept",
      tradeId: counter.state.trades![0]!.tradeId,
    });
    const refused = { ok: false, reason };
    expect([gift, offer, accept]).toMatchObject([refused, refused, refused]);
  },
);

it("passes all that is in a bag that is handed over, and nothing of a third's", async () => {
  const room = await roomOf(ANN, PEER);
  /** A bag of `who`'s, with two cups in it, the second of them `whose`. */
  const bagOf = (who: Holder, whose: Holder) => [
    {
      ...{ objectId: "bag", ...near, heldBy: who, ...ownedBy(who) },
      containment: { kind: "object", capacity: 4 },
    },
    ...[who, whose].map((owner, at) => ({
      ...{ objectId: `cup-${at}`, ...near, ...ownedBy(owner) },
      containment: { kind: "object", capacity: 1, containerId: "bag" },
    })),
  ];
  // Two players act here, so what is one's is kept from the others.
  const visitors = ["ada", "ben"].map((personaId) => ({
    ...{ principalId: personaId, worldMembershipId: `${personaId}-member`, personaId },
    ...{ spaceId: body.spaceId, placedBy: "joined", turn: 1, discoveries: [], crossings: [] },
  }));
  const settle = (whose: Holder) => {
    const state = having(room.state, bagOf(ANN, whose), { visitors });
    const made = offered({ ...room, state }, ANN, PEER, { objectId: "bag" }, HAT);
    return act(room, made.state!, PEER, { kind: "trade-accept", tradeId: "swap" });
  };
  const own = settle(ANN);
  const owners = ["bag", "cup-0", "cup-1"].map(
    (id) => own.state!.entities.find(({ objectId }) => objectId === id)!.ownership!.owner,
  );
  expect(owners).toEqual([PEER, PEER, PEER]);
  expect(settle(ADA)).toEqual({ refused: "ownership.consent@1" });
  // It may go back to the one whose it is.
  expect(settle(PEER).events).toEqual(["trade.settled"]);
});

it("trades a side's things only within the side, whose title no member can pass", async () => {
  const room = await roomOf(ADA, BEN);
  const seat = (personaId: string, sideId: string) => ({
    ...{ principalId: personaId, worldMembershipId: `${personaId}-member`, personaId, sideId },
  });
  const side = (id: string, things: string[]) => ({
    ...{ id, name: id, capacity: 2, holds: { things }, onAbandon: { kind: "hold" as const } },
  });
  const map = { ...CARRYING, consent: true } as never;
  const offer = (benOn: string) => {
    const games = applyGameFact(
      undefined,
      {
        ...{ action: "game-start", gameId: "g", game: "game", begins: true },
        sides: [side("a", ["drum"]), side("b", [])],
        players: [seat("ada", "a"), seat("ben", benOn)],
      } as never,
      room.state.simulationTime,
    );
    return decideVisitorTrade(
      policy,
      createWorldState({ ...room.state, games }),
      { personaId: "ada", spaceId: body.spaceId, policy: map },
      { kind: "trade-offer", to: "ben", give: "drum", want: "hat" },
    );
  };
  expect(offer("b")).toMatchObject({ ok: false, code: "not-yours" });
  expect(offer("a")).toMatchObject({ ok: true });
});

it("settles food for water between two residents' stores as one event", async () => {
  const room = await roomOf(ANN, PEER);
  const state = storing(room.state);
  const made = act(room, state, ANN, {
    ...{ kind: "trade-offer", tradeId: "swap", toActorId: "peer" },
    ...{ give: FOOD, receiveObjectId: "ann-water", want: WATER },
  });
  const accept = { kind: "trade-accept", tradeId: "swap", receiveObjectId: "peer-food" };
  expect(made.refused).toBeUndefined();
  const settled = act(room, made.state!, PEER, accept);
  expect(settled.events).toEqual(["trade.settled"]);
  expect(stores.map(({ objectId }) => holds(settled.state!, objectId))).toEqual([5, 4, 5, 6]);
});

it("takes an amount into the store it names, whatever its id, unless that store is handed over", async () => {
  const room = await roomOf(ANN, PEER);
  const purse = {
    objectId: "hands",
    ...near,
    heldBy: ANN,
    resource: { kind: "coin", quantity: 3 },
  };
  const state = having(room.state, [{ ...purse, containment: { kind: "object", capacity: 50 } }]);
  const offer = { kind: "trade-offer", tradeId: "swap", toActorId: "peer", want: COINS };
  const settle = (give: object) => {
    const made = act(room, state, ANN, { ...offer, give, receiveObjectId: "hands" });
    return act(room, made.state!, PEER, { kind: "trade-accept", tradeId: "swap" });
  };
  const settled = settle(DRUM);
  expect(holds(settled.state!, "hands")).toBe(8);
  expect(inHand(settled.state!, PEER)).toEqual(["7 coin", "drum", "hat"]);
  // All of an amount goes as the thing it is.
  for (const whole of [{ objectId: "hands" }, { objectId: "hands", kind: "coin", quantity: 3 }])
    expect(settle(whole)).toEqual({ refused: expect.stringMatching(/^trade\./u) });
});

it("ends an offer of a store's food for a thing in a hand once the food runs short", async () => {
  const room = await roomOf(ANN, PEER);
  const offer = { kind: "trade-offer", tradeId: "swap", toActorId: "peer", give: FOOD };
  const lapsed = (more: object) => {
    const made = act(room, storing(room.state), ANN, { ...offer, ...more });
    const short = createWorldState({
      ...made.state!,
      entities: made.state!.entities.map((entity) =>
        entity.objectId === "ann-food"
          ? { ...entity, resource: { ...entity.resource!, quantity: 3 } }
          : entity,
      ),
    });
    const soon = (short.simulationTime + 1n) as SimTimeMs;
    return pass(room, short, soon).events.filter(({ type }) => type === "trade.lapsed").length;
  };
  expect(lapsed({ want: HAT })).toBe(1);
  // From store to store it stands, for such stores fill again.
  expect(lapsed({ want: WATER, receiveObjectId: "ann-water" })).toBe(0);
});

it("trades plot water by kind or by can only while the can is in place", async () => {
  const { state } = await roomOf(ADA, BEN);
  const plot = {
    id: "bed",
    name: "Bed",
    plantId: "plant",
    waterObjectId: "can",
    foodObjectId: "basket",
  };
  const rules = {
    ...policy,
    plots: { schemaVersion: 1 as const, wetnessPerWaterUnit: 1, entries: [plot] },
  };
  const offer = (give: string, placement: object) =>
    decideVisitorTrade(
      rules,
      having(
        state,
        [
          { ...near, objectId: "plant" },
          { ...near, objectId: "basket", resource: { kind: "food", quantity: 0 } },
          { ...near, objectId: "can", resource: { kind: "water", quantity: 3 }, ...placement },
        ],
        { plots: [{ plotId: "bed", grants: [], holderPersonaId: "ada" }] },
      ),
      { personaId: "ada", spaceId: body.spaceId },
      { kind: "trade-offer", to: "ben", give, giveQuantity: 1, want: "hat" },
    );
  for (const give of ["can", "water"]) {
    expect(offer(give, {})).toMatchObject({
      ok: true,
      fact: { offer: { give: { objectId: "can", kind: "water", quantity: 1 } } },
    });
    for (const placement of [
      { containment: { kind: "object", capacity: 3, containerId: "subject" } },
      { heldBy: ANN },
    ]) {
      expect(offer(give, placement)).toMatchObject({
        ok: false,
        code: give === "can" ? "short" : "no-plot",
      });
    }
  }
});

it("lets a visitor name which of two piles they trade from", async () => {
  const room = await roomOf(ADA, BEN);
  const twigs = { objectId: "twigs", ...near, heldBy: ADA, resource: { kind: "log", quantity: 3 } };
  const state = having(room.state, [{ ...twigs, containment: { kind: "object", capacity: 1 } }]);
  const swap = { kind: "trade-offer", to: "ben", giveQuantity: 2, want: "hat" };
  const from = (give: string) => act(room, state, ADA, { ...swap, give }).state!.trades![0]!.give;
  expect(from("log")).toMatchObject({ objectId: "logs", quantity: 2 });
  expect(from("twigs")).toEqual({ objectId: "twigs", kind: "log", quantity: 2 });
  const made = act(room, state, ADA, { ...swap, give: "twigs" });
  const { tradeId } = made.state!.trades![0]!;
  const settled = act(room, made.state!, BEN, { kind: "trade-accept", tradeId });
  expect([holds(settled.state!, "logs"), holds(settled.state!, "twigs")]).toEqual([20, 1]);
});

it("replays how a journal from before offers lapsed settled and dropped them", async () => {
  const room = await roomOf(ADA, BEN);
  const made = offered(room, ADA, BEN, LOGS, COINS) as { state: WorldState };
  const [open] = made.state.trades!;
  // A trade by hand was recorded as a change of amounts that names the offer it settled.
  const fact = parseVisitorAmountFact({
    ...{ action: "amounts", personaId: "ben", changes: [], tradeId: open!.tradeId },
  })!;
  expect(applyVisitorAmountFact(made.state, fact).trades).toEqual([]);
  expect(() => applyVisitorAmountFact(room.state, fact)).toThrow("unknown offer");

  // The end of a claim took its holder's offers of food or water with it, and no others.
  const plots = [{ plotId: "bed", grants: [], holderPersonaId: "ada" }];
  const poured = { ...open!, tradeId: "poured", give: { ...FOOD } };
  const before = { ...made.state, plots, trades: [open!, poured] } as unknown as WorldState;
  const left = (offersStand: boolean) =>
    endPlotClaim(before, "bed", "plant", "stays", offersStand).trades!.map((one) => one.tradeId);
  expect(left(false)).toEqual([open!.tradeId]);
  expect(left(true)).toEqual([open!.tradeId, "poured"]);
});

it("checks resident loads including stores before settling a hand trade", async () => {
  const room = await roomOf(ANN, PEER);
  const state = storing(room.state);
  const made = offered({ ...room, state }, ANN, PEER, DRUM, HAT);
  const accept = { kind: "trade-accept", tradeId: "swap" };
  const settle = (mass: number) =>
    act(
      {
        ...room,
        input: {
          ...room.input,
          people: {
            policy: {
              ...CARRYING,
              carrying: true,
              facts: [
                { subject: "peer-food", fact: "mass", value: 24000 },
                { subject: "drum", fact: "mass", value: mass },
              ],
            },
            possessions: [],
          },
        } as unknown as Room["input"],
      },
      made.state!,
      PEER,
      accept,
    );
  expect(settle(1000).events).toEqual(["trade.settled"]);
  expect(settle(1001)).toEqual({ refused: "trade.quantity@1" });
  expect(holderOf(made.state!, "drum")).toEqual(ANN);
});

it("teaches only the member who traded with a resident and records both recipients", async () => {
  const room = await roomOf(ADA, PEER);
  const visitors = ["first", "second"].map((principalId, i) => ({
    principalId,
    worldMembershipId: "member",
    personaId: "ada",
    spaceId: body.spaceId,
    placedBy: "join",
    turn: i + 1,
    discoveries: [],
    crossings: [],
  }));
  const state = having(room.state, [], { visitors });
  const map = {
    ...CARRYING,
    entities: ["hat", "drum"].map((id) => ({ id, name: id, description: id, discoverBy: "touch" })),
  } as never;
  const player = state.visitors![0]!;
  const offered = decideVisitorTrade(
    policy,
    state,
    { personaId: "ada", visitorKey: visitorKey(player), spaceId: body.spaceId, policy: map },
    { kind: "trade-offer", to: "peer", give: "drum", want: "hat" },
  );
  if (!offered.ok) throw new Error(offered.reason);
  const live = LiveWorld.from(offered.state);
  const { told } = act(
    room,
    live.state,
    PEER,
    { kind: "trade-accept", tradeId: offered.state.trades![0]!.tradeId },
    live,
  );
  const replayed = LiveWorld.from(offered.state);
  for (const event of told!) replayed.replay(event);
  for (const { state } of [live, replayed]) {
    expect(state.visitors?.map((b) => b.discoveries)).toEqual([["hat"], []]);
    expect(state.entities.find((e) => e.objectId === "hat")?.carriage?.last).toBe("ada");
    expect(state.entities.find((e) => e.objectId === "drum")?.carriage?.residents).toEqual([
      "peer",
    ]);
  }
});

it.each(["steady", "steady without carrying", "lift", "free"])(
  "counts committed hands for pickup, division and trade (%s)",
  async (help) => {
    const room = await roomOf(ADA, BEN);
    const map = {
      ...CARRYING,
      carrying: help !== "steady without carrying",
      entities: [{ id: "cup", name: "Cup", description: "A cup" }],
      facts: [{ subject: "beam", fact: "size", value: "armful" }],
    } as unknown as InstalledMap;
    const visitor = {
      personaId: "ada" as WorldPersonaId,
      spaceId: body.spaceId,
      roles: [],
      senses: emptyVisitorSenses,
      presentPersonas: [],
    };
    const loose = (objectId: string) => ({
      ...near,
      objectId,
      containment: { kind: "object", capacity: 1 },
    });
    // Ada holds two small things. Steadying the gate or sharing the beam takes the other hand.
    const state = having(room.state, [loose("beam"), loose("cup")], {
      visitors: [
        {
          principalId: "first",
          worldMembershipId: "member",
          personaId: "ada",
          spaceId: body.spaceId,
          placedBy: "join",
          turn: 1,
          discoveries: [],
          crossings: [],
        },
      ],
      ...(help.startsWith("steady") && {
        waySupport: [
          {
            spaceId: body.spaceId,
            exit: "gate",
            by: "ben",
            helper: ADA,
            help: "steady",
            agreed: true,
          },
        ],
      }),
      ...(help === "lift" && {
        lifts: [{ objectId: "beam", people: 2, bearers: [ADA, ANN], asked: [], up: true }],
      }),
    });
    const current = { state, possessions: state.entities.flatMap(possessionOf) };
    const pickup = decideVisitorMobility(map, current, visitor, {
      kind: "pickup",
      objectId: "cup" as ObjectId,
    });
    const ask = { kind: "amount-divide", objectId: "logs" } as const;
    const divide = decideVisitorAmount(policy, map, current, visitor, { ...ask, quantity: 1 });
    const accept = (made: ReturnType<typeof offered>, personaId: string) =>
      decideVisitorTrade(
        policy,
        made.state!,
        { personaId, spaceId: body.spaceId, policy: map },
        { kind: "trade-accept", tradeId: made.state!.trades![0]!.tradeId },
      );
    const result = (decision: { ok: true } | { ok: false; code: string }) =>
      decision.ok ? "ok" : decision.code;
    const expected = help === "free" ? "ok" : "too-much";
    expect({
      pickup: result(pickup),
      divide: result(divide),
      offering: result(accept(offered({ ...room, state }, ADA, BEN, LOGS, HAT), "ben")),
      accepting: result(accept(offered({ ...room, state }, BEN, ADA, HAT, LOGS), "ada")),
      limit: mostVisitorAmount(policy, map, current, visitor, ask),
    }).toEqual({
      pickup: expected,
      divide: expected,
      offering: expected,
      accepting: expected,
      limit: help === "free" ? 19 : 0,
    });
  },
);

it("uses the market's offer lifetime and quotas in each place independently", async () => {
  const { state } = await roomOf(ADA, BEN);
  const visitor = { personaId: "ada", spaceId: body.spaceId };
  const swap = { kind: "trade-offer", to: "ben", give: "drum", want: "hat" } as const;
  const trading = {
    schemaVersion: 1 as const,
    maxOpenOffers: 2,
    maxPlayerOffers: 1,
    offerDurationMs: 4500,
  };
  const market = { ...policy, trading };
  const made = decideVisitorTrade(market, state, visitor, swap);
  if (!made.ok) throw new Error(made.reason);
  expect(made.state.trades![0]!.deadline).toBe(state.simulationTime + 4500n);
  expect(applyVisitorTradeFact(state, made.fact)).toEqual(made.state);
  expect(decideVisitorTrade(market, made.state, visitor, swap)).toMatchObject({
    code: "offers-full",
  });
  const day = decideVisitorTrade(
    { ...policy, environment: { ...policy.environment!, dayLengthMs: 32000n } },
    state,
    visitor,
    swap,
  );
  expect(day.ok && day.state.trades![0]!.deadline).toBe(state.simulationTime + 32000n);
  for (const limits of [{ maxOpenOffers: 16385 }, { maxPlayerOffers: 0 }, { offerDurationMs: 0 }])
    expect(() => validateTradingPolicy({ ...trading, ...limits })).toThrow();
  validateTradingPolicy({ ...trading, maxOpenOffers: 10000, maxPlayerOffers: 1000 });

  const places = [
    { placeId: "port", spaces: [body.spaceId] },
    { placeId: "mine", spaces: ["shaft"] },
  ];
  const rules = { ...market, places, trading: { ...trading, maxOpenOffers: 1 } };
  const frame = state.spatialFrames[0]!;
  const second = { ...frame, frameId: "mine" as typeof frame.frameId };
  const elsewhere = state.entities
    .filter((e) => e.heldBy)
    .map((e) => ({
      ...e,
      objectId: `mine-${e.objectId}`,
      spaceId: "shaft",
      pose: { ...e.pose, frameId: second.frameId },
    }));
  const whole = having(state, elsewhere, {
    spatialFrames: [frame, second].sort((a, b) => a.frameId.localeCompare(b.frameId)),
  });
  const [port, mine] = splitIntoPlaces(rules, whole, [
    { spaceId: body.spaceId, frameId: frame.frameId },
    { spaceId: "shaft", frameId: second.frameId },
  ]);
  const first = decideVisitorTrade(rules, port!.state, visitor, swap);
  if (!first.ok) throw new Error(first.reason);
  expect(
    decideVisitorTrade(
      rules,
      first.state,
      { ...visitor, personaId: "ben" },
      { ...swap, to: "ada", give: "hat", want: "drum" },
    ),
  ).toMatchObject({ code: "offers-full" });
  expect(
    decideVisitorTrade(
      rules,
      mine!.state,
      { ...visitor, spaceId: "shaft" },
      { ...swap, give: "mine-drum", want: "mine-hat" },
    ),
  ).toMatchObject({ ok: true });
});

it("asks for carried goods in a market without plots", async () => {
  const { state } = await roomOf(ADA, BEN);
  expect(
    decideVisitorTrade(
      policy,
      state,
      { personaId: "ada", spaceId: body.spaceId },
      {
        kind: "trade-offer",
        to: "ben",
        give: "food",
        giveQuantity: 1,
        want: "water",
        wantQuantity: 1,
      },
    ),
  ).toEqual({
    ok: false,
    code: "short",
    reason: "You need to carry something that holds those goods.",
  });
});

function deliveryBody(personaId: string, worldMembershipId = personaId) {
  return {
    personaId,
    principalId: personaId,
    worldMembershipId,
    spaceId: body.spaceId,
    placedBy: "joined",
    turn: 1,
    discoveries: [],
    crossings: [],
  };
}

function fallen(personaId: string) {
  return {
    ...deliveryBody(personaId),
    needs: {
      hunger: 0,
      thirst: 0,
      wetness: 0,
      health: 0,
      hungerRemainder: 0n,
      thirstRemainder: 0n,
      wetnessRemainder: 0n,
      healthRemainder: 0n,
      integratedAt: 0n,
      worn: [],
      diedBy: "injury",
    },
  };
}

const deliveryOffer = (role: "debtor" | "creditor", other: Holder) =>
  ({
    kind: "delivery-offer",
    role,
    other,
    promised: { kind: "log", quantity: 4 },
    deadline: "1000000",
    inReturn: { kind: "coin", quantity: 3 },
  }) as const;
const acceptDeal = { kind: "delivery-accept", deliveryId: "deal" } as const;

it.each(["debtor", "creditor"] as const)(
  "refuses delivery acceptance after the proposing %s dies",
  async (role) => {
    const proposer = player("a"),
      other = player("b");
    const [debtor, creditor] = role === "debtor" ? [proposer, other] : [other, proposer];
    const room = await roomOf(debtor, creditor);
    const ctx = { policy, spaceId: body.spaceId };
    const state = having(room.state, [], { visitors: [deliveryBody("a"), deliveryBody("b")] });
    const offer = decideDelivery(
      { ...ctx, state, by: proposer },
      deliveryOffer(role, other),
      "deal",
    );
    if (!offer.ok) throw Error(offer.reason);
    const after = having(offer.state, [], {
      visitors: [
        fallen("a"),
        { ...deliveryBody("a", "second"), spaceId: "elsewhere" },
        deliveryBody("b"),
      ],
    });
    const before = structuredClone(after);
    expect(decideDelivery({ ...ctx, state: after, by: other }, acceptDeal, "answer")).toEqual({
      ok: false,
      code: "unavailable",
      reason: "Both parties must be alive and here to agree to a delivery.",
    });
    expect(after).toEqual(before);
    expect(after.deliveries?.[0]?.acceptedAt).toBeUndefined();
    expect(inHand(after, debtor)).toEqual(["20 log", "drum"]);
    expect(inHand(after, creditor)).toEqual(["12 coin", "hat"]);
  },
);

it("lets returned players make and accept a delivery with new bodies", async () => {
  const debtor = player("a"),
    creditor = player("b");
  const room = await roomOf(debtor, creditor);
  const state = having(room.state, [], {
    visitors: [fallen("a"), deliveryBody("a", "second"), fallen("b"), deliveryBody("b", "second")],
  });
  const ctx = { policy, spaceId: body.spaceId };
  const offer = decideDelivery(
    { ...ctx, state, by: debtor },
    deliveryOffer("debtor", creditor),
    "deal",
  );
  if (!offer.ok) throw Error(offer.reason);
  const paid = decideDelivery({ ...ctx, state: offer.state, by: creditor }, acceptDeal, "answer");
  if (!paid.ok) throw Error(paid.reason);
  expect(paid.state.deliveries).toMatchObject([{ debtor, creditor, remaining: 4, acceptedAt: 0n }]);
  expect(inHand(paid.state, debtor)).toEqual(["20 log", "3 coin", "drum"]);
  expect(inHand(paid.state, creditor)).toEqual(["9 coin", "hat"]);
});

it("takes just the promised return at agreement in a crew or between players", async () => {
  for (const [debtor, creditor] of [
    [resident("subject"), resident("peer")],
    [player("a"), player("b")],
  ] as const) {
    const { state } = await roomOf(debtor, creditor);
    const visitors = [debtor, creditor].flatMap((who) =>
      who.kind === "persona"
        ? [
            {
              personaId: who.personaId,
              principalId: who.personaId,
              worldMembershipId: who.personaId,
              spaceId: body.spaceId,
              placedBy: "joined",
              turn: 1,
              discoveries: [],
              crossings: [],
            },
          ]
        : [],
    );
    const before = visitors.length ? createWorldState({ ...state, visitors } as never) : state;
    const ctx = { policy, spaceId: body.spaceId };
    const proposed = decideDelivery(
      { ...ctx, by: creditor, state: before },
      {
        kind: "delivery-offer",
        role: "creditor",
        other: debtor,
        promised: { kind: "log", quantity: 4 },
        deadline: "1000000",
        inReturn: { kind: "coin", quantity: 3 },
      },
      "deal",
    );
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) throw Error(proposed.reason);
    const yes = { kind: "delivery-accept", deliveryId: "deal" } as const;
    const paid = decideDelivery({ ...ctx, by: debtor, state: proposed.state }, yes, "answer");
    expect(paid.ok).toBe(true);
    if (!paid.ok) throw Error(paid.reason);
    const fact = parseDeliveryFact(JSON.parse(JSON.stringify(paid.fact)))!;
    expect(applyDeliveryFact(proposed.state, fact)).toEqual(paid.state);
    if (fact.action === "delivery-accept" && fact.moves) {
      const wrong = {
        ...fact,
        moves: {
          ...fact.moves,
          hands: fact.moves.hands.map((hand) => ({ ...hand, to: creditor })),
        },
      };
      expect(() => applyDeliveryFact(proposed.state, wrong)).toThrow("payment disagrees");
    }
    expect(inHand(paid.state, debtor)).toEqual(["20 log", "3 coin", "drum"]);
    expect(inHand(paid.state, creditor)).toEqual(["9 coin", "hat"]);
    expect(paid.state.deliveries).toMatchObject([{ remaining: 4, acceptedAt: 0n }]);
    expect(decideDelivery({ ...ctx, by: debtor, state: paid.state }, yes, "again").ok).toBe(false);
  }
});

it.each(["water", "hat"])(
  "receives delivery payment of %s for the proposing member",
  async (payment) => {
    const room = await roomOf(ADA, PEER);
    const visitors = ["first", "second"].map((principalId, i) => ({
      principalId,
      worldMembershipId: "member",
      personaId: "ada",
      spaceId: body.spaceId,
      placedBy: "join",
      turn: i + 1,
      discoveries: [],
      crossings: [],
    }));
    const vessel = (objectId: string, heldBy: Holder, quantity: number) => ({
      ...near,
      objectId,
      heldBy,
      resource: { kind: "water", quantity, capacity: 5 },
    });
    const state = having(
      room.state,
      [vessel("full", ADA, 5), vessel("spare", ADA, 2), vessel("source", PEER, 4)],
      { visitors },
    );
    const map = {
      ...CARRYING,
      entities: [{ id: "hat", name: "hat", description: "hat", discoverBy: "touch" }],
    } as never;
    const ctx = { policy, spaceId: body.spaceId, map };
    const offer = decideDelivery(
      { ...ctx, state, by: ADA, recipientKey: visitorKey(state.visitors![0]!) },
      {
        kind: "delivery-offer",
        role: "debtor",
        other: PEER,
        promised: { kind: "log", quantity: 1 },
        deadline: "1000000",
        inReturn: payment === "water" ? { kind: "water", quantity: 3 } : { objectId: "hat" },
      },
      "deal",
    );
    if (!offer.ok) throw Error(offer.reason);
    const pending = applyDeliveryFact(
      state,
      parseDeliveryFact(JSON.parse(JSON.stringify(offer.fact)))!,
    );
    expect(pending).toEqual(offer.state);
    const paid = decideDelivery(
      { ...ctx, state: pending, by: PEER },
      { kind: "delivery-accept", deliveryId: "deal" },
      "answer",
    );
    if (!paid.ok) throw Error(paid.reason);
    expect(applyDeliveryFact(pending, paid.fact)).toEqual(paid.state);
    if (payment === "water") {
      expect(["full", "spare", "source"].map((id) => holds(paid.state, id))).toEqual([5, 5, 1]);
    } else {
      expect(holderOf(paid.state, "hat")).toEqual(ADA);
      expect(paid.state.visitors?.map((b) => b.discoveries)).toEqual([["hat"], []]);
    }
  },
);

it("sets aside named goods and outstanding units before a resident trades", async () => {
  for (const other of [BEN, PEER]) {
    const room = await roomOf(ANN, other);
    const at = room.state.simulationTime;
    const terms = { debtor: ANN, creditor: ADA, deadline: (at + 1000000n) as SimTimeMs };
    const pending = offerDelivery([], { ...terms, deliveryId: "first", give: DRUM }, ANN, at)!;
    const open = offered(
      { ...room, state: withDeliveries(room.state, pending) },
      ANN,
      other,
      DRUM,
      HAT,
    );
    expect(open.events).toEqual(["trade.offered"]);
    const accepted = answerDelivery(pending, "first", ADA, "accept", at)!;
    const take = { kind: "trade-accept", tradeId: "swap" };
    expect(act(room, withDeliveries(open.state!, accepted), other, take).refused).toBe(
      other.kind === "persona" ? "short" : "trade.quantity@1",
    );
    const released = answerDelivery(accepted, "first", ADA, "release", at)!;
    expect(act(room, withDeliveries(open.state!, released), other, take).state?.trades).toEqual([]);
    const logs = offerDelivery(
      accepted,
      { ...terms, deliveryId: "second", give: { kind: "log", quantity: 13 } },
      ANN,
      at,
    )!;
    const state = withDeliveries(room.state, answerDelivery(logs, "second", ADA, "accept", at)!);
    expect(offered({ ...room, state }, ANN, other, DRUM, HAT).refused).toBe("trade.quantity@1");
    expect(offered({ ...room, state }, ANN, other, LOGS, HAT).refused).toBe("trade.quantity@1");
    const surplus = offered({ ...room, state }, ANN, other, { ...LOGS, quantity: 7 }, HAT);
    const done = act(room, surplus.state!, other, take);
    expect(inHand(done.state!, ANN)).toEqual(["13 log", "drum", "hat"]);
    expect(done.state!.deliveries).toEqual(state.deliveries);
  }
});

it("hands over promised goods in the room and replays the exact balance", async () => {
  const room = await roomOf(ANN, PEER);
  const at = room.state.simulationTime;
  const common = { debtor: ANN, creditor: PEER, deadline: (at + 1000n) as SimTimeMs };
  const named = offerDelivery([], { ...common, deliveryId: "drum", give: DRUM }, ANN, at)!;
  const logs = offerDelivery(
    answerDelivery(named, "drum", PEER, "accept", at)!,
    { ...common, deliveryId: "logs", give: { kind: "log", quantity: 7 } },
    ANN,
    at,
  )!;
  const food = offerDelivery(
    answerDelivery(logs, "logs", PEER, "accept", at)!,
    { ...common, deliveryId: "food", give: { kind: "food", quantity: 4 } },
    ANN,
    at,
  )!;
  const before = withDeliveries(
    storing(room.state),
    answerDelivery(food, "food", PEER, "accept", at)!,
  );
  const result = pass(room, before, (at + 10n) as SimTimeMs);
  expect(result.events.filter((e) => e.type === "delivery.given")).toHaveLength(3);
  expect(stores.map(({ objectId }) => holds(result.state, objectId))).toEqual([5, 1, 5, 9]);
  expect(inHand(result.state, ANN)).toEqual(["13 log"]);
  expect(inHand(result.state, PEER)).toEqual(["12 coin", "7 log", "drum", "hat"]);
  expect(result.state.deliveries).toBeUndefined();
  expect(result.events.reduce(reduceWorldEvent, before)).toEqual(result.state);
});

it("hands over promised units only when the player is present, leaving the rest due", async () => {
  const room = await roomOf(ANN, BEN);
  const at = room.state.simulationTime;
  const pending = offerDelivery(
    [],
    {
      debtor: ANN,
      creditor: BEN,
      deadline: (at + 1000n) as SimTimeMs,
      deliveryId: "logs",
      give: { kind: "log", quantity: 25 },
    },
    BEN,
    at,
  )!;
  const before = withDeliveries(room.state, answerDelivery(pending, "logs", ANN, "accept", at)!);
  const away = pass(room, before, (at + 10n) as SimTimeMs);
  expect(away.state.deliveries?.[0]?.remaining).toBe(25);
  const present = having(away.state, [], {
    visitors: [
      {
        principalId: "ben",
        worldMembershipId: "member",
        personaId: "ben",
        spaceId: body.spaceId,
        placedBy: "joined",
        turn: 1,
        discoveries: [],
        crossings: [],
      },
    ],
  });
  const live = LiveWorld.from(present);
  const world = { template: room.input, state: live.state, schedules: away.schedules };
  const result = executeWorldKernel(advanceInput(world as never, "return", at + 20n), {
    mode: "test",
    live,
  });
  if (!result.ok) throw Error(JSON.stringify(result.error));
  const replay = LiveWorld.from(present);
  for (const e of result.result.events) replay.replay(e);
  for (const { state } of [live, replay]) {
    expect(holderOf(state, "logs")).toEqual(BEN);
    expect(state.deliveries?.[0]?.remaining).toBe(5);
  }
});

it("resident proposes delivery through its own command and the other answers by policy", async () => {
  const action = {
    kind: "delivery-offer",
    role: "debtor",
    other: PEER,
    promised: DRUM,
    inReturn: HAT,
    deadline: "10000",
  };
  const propose = { kind: "delivery-act", action };
  const closed = await roomOf(ANN, PEER);
  expect(act(closed, closed.state, ANN, propose).refused).toBe("delivery.consent@1");
  const room = await roomOf(ANN, PEER, [
    {
      actorId: "peer",
      role: "creditor",
      promised: DRUM,
      inReturn: HAT,
      maxTermMs: 10000,
      minTrust: 0,
    },
  ]);
  const result = act(room, room.state, ANN, propose);
  expect(result.events).toEqual(["delivery.acted"]);
  const state = result.state!;
  expect(state.deliveries).toMatchObject([
    { debtor: ANN, creditor: PEER, give: DRUM, remaining: 1, acceptedAt: 0n },
  ]);
  expect(holderOf(state, "hat")).toEqual(ANN);
  const release = {
    kind: "delivery-act",
    action: { kind: "delivery-release", deliveryId: state.deliveries![0]!.deliveryId },
  };
  expect(act(room, state, ANN, release).refused).toBe("delivery.consent@1");
  const released = act(room, state, PEER, release);
  expect(released.events).toEqual(["delivery.acted"]);
  expect(released.state).not.toHaveProperty("deliveries");

  const visiting = await roomOf(ANN, BEN);
  const before = createWorldState({
    ...visiting.state,
    visitors: [
      {
        personaId: "ben",
        principalId: "ben",
        worldMembershipId: "ben",
        spaceId: body.spaceId,
        placedBy: "joined",
        turn: 1,
        discoveries: [],
        crossings: [],
      },
    ],
  } as never);
  const pending = act(visiting, before, ANN, { ...propose, action: { ...action, other: BEN } })
    .state!;
  const id = pending.deliveries![0]!.deliveryId;
  expect(pending.deliveries![0]).not.toHaveProperty("acceptedAt");
  expect(holderOf(pending, "hat")).toEqual(BEN);
  const answer = decideDelivery(
    { policy, state: pending, spaceId: body.spaceId, by: BEN },
    { kind: "delivery-accept", deliveryId: id },
    "yes",
  );
  if (!answer.ok) throw Error(answer.reason);
  expect(holderOf(answer.state, "hat")).toEqual(ANN);
  expect(answer.state.deliveries).toMatchObject([{ debtor: ANN, creditor: BEN, acceptedAt: 0n }]);
  expect(applyDeliveryFact(pending, answer.fact)).toEqual(answer.state);
  expect(
    act(visiting, pending, ANN, {
      kind: "delivery-act",
      action: { kind: "delivery-withdraw", deliveryId: id },
    }).events,
  ).toEqual(["delivery.acted"]);
});
