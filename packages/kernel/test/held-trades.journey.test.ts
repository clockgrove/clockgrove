// test-tier: 0
// test-seconds: 1
// test-claim: Players and residents, in any pairing, trade any whole thing or amount they hold as one
//   conserved event or not at all, and an offer ends by the world's time or once its goods are gone,
//   which the residents it was between are told of

import type { ObjectId, SimTimeMs, WorldPersonaId } from "@clockgrove/contracts";
import {
  createWorldState,
  decodeWorldScenario,
  type Holder,
  OFFER_STANDS_MS,
  reduceWorldEvent,
  type TradeSide,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  applyVisitorTradeFact,
  decideVisitorTrade,
  type VisitorTradeAction,
  type VisitorTradeDecision,
  worldPerceptions,
} from "../src/index.js";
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
async function roomOf(from: Holder, to: Holder) {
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
      { objectId: "peer", ...near, needs: body.needs! },
      thing("drum", from),
      thing("hat", to),
      thing("logs", from, { kind: "log", quantity: 20 }),
      thing("coins", to, { kind: "coin", quantity: 12 }),
    ].toSorted((a, b) => (a.objectId < b.objectId ? -1 : 1)),
  } as never);
  const pack = { ...decoded.pack, policy };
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
function act({ input }: Room, state: WorldState, who: Holder, act: object) {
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
  });
  if (!outcome.ok) return { refused: outcome.error.check };
  const { events, state: next } = outcome.result;
  expect(events.reduce(reduceWorldEvent, state)).toEqual(next);
  return { state: next, events: events.map(({ type }) => type) };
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
          ...{ kind: "trade-offer", tradeId: "swap", give, want, receiveObjectId: "hands" },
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
  const accept = {
    kind: "trade-accept",
    ...(to.kind === "character" && { receiveObjectId: "hands" }),
  };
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

it("keeps a thing tied to another out of a trade until it is untied", async () => {
  const room = await roomOf(ADA, BEN);
  const map = {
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
