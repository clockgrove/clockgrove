// test-tier: 0
// test-seconds: 0.4
// test-claim: Visitors divide, join, give, trade and make what comes in amounts with their own
//   hands, single one out, strike a group for a loss that is told, and see amounts in words, with
//   exact numbers only of what they hold

import type { PrincipalId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState, type WorldState } from "@clockgrove/domain";
import {
  countedAmounts,
  emptyVisitorSenses,
  lookAsVisitor,
  makeableFrom,
  type Possession,
  type VisitorMap,
  withAmounts,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  executeWorldCommand,
  replayCommons,
  replayMobility,
  replayRecordedUse,
  visitorPossession,
  type WorldCommandAppend,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const yard = "yard" as SpaceId;
const allow = "allow" as const;
const thing = (id: string, more = {}) => ({ id, name: id, description: `A ${id}.`, ...more });
const policy: VisitorMap = {
  carrying: true,
  entrySpaceId: yard,
  spaces: [{ id: yard, name: "Yard", description: "A yard.", exits: [] }],
  entities: [
    thing("logs"),
    thing("purse"),
    thing("flock", { targetUses: ["strike"], visitorUses: ["strike"] }),
    thing("stick", { toolUses: ["strike"] }),
    thing("crowd"),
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
    archetypes: [{ id: "heap", mobility: "world" }],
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
    kind("fence", "fences", 1500),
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

/** A yard with Ada and Bob in it, whose acts are journaled, and replayed as they are. */
function theYard() {
  let state: WorldState = start;
  const holders = new Map<string, Possession["holder"]>([
    ["logs", { kind: "persona", personaId: "ada" as WorldPersonaId }],
    ["stick", { kind: "persona", personaId: "ada" as WorldPersonaId }],
    ["purse", { kind: "persona", personaId: "bob" as WorldPersonaId }],
  ]);
  let acts = 0;
  const possessions = () =>
    [...holders].map(([objectId, holder]) => ({ objectId, holder })) as Possession[];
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
        visitors: { policy, contentHash: "pack", spaceDefinitions, facts: [] },
        behavior: {
          behaviorFor: async () =>
            ({
              contentHash: "pack",
              policy: { version: "1", amounts, trading: { schemaVersion: 1 } },
            }) as never,
        },
        journal: {
          async executeWorldCommand(_: unknown, step: (locked: never) => WorldCommandAppend) {
            append = step({
              document: { state, randomState: "untouched", schedules: [] },
              schedules: [],
              coveredHeadSequence: 0n,
              revision: state.revision,
              packContentHash: "pack",
              visitorAnchor: yard,
              visitorSenses: emptyVisitorSenses,
              holdings: {
                possessions: possessions(),
                presentPersonas: [personaId === "ada" ? "bob" : "ada"],
              },
            } as never);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    if (append.outcome === "rejected")
      return (append.stableResult as { refusal: { code: string } }).refusal.code;
    // The journaled events alone leave the world and the hands the act did.
    for (const event of append.events) {
      const replay = { "visitor.commons": replayCommons, "visitor.mobility": replayMobility };
      state = (replay[event.type as keyof typeof replay] ?? replayRecordedUse)(
        state,
        event.payload,
      );
      if (event.type !== "visitor.mobility") continue;
      const { action } = event.payload as { action: { objectId: string } };
      const held = visitorPossession(event);
      if (held) holders.set(held.objectId, held.holder);
      else holders.delete(action.objectId);
    }
    expect(state.revision.toString()).toBe((append.stableResult as { revision: string }).revision);
    return append.stableResult as { made: string; lost: object };
  };
  return {
    act: act as (
      personaId: "ada" | "bob",
      type: string,
      payload: object,
    ) => Promise<{ made: string; lost: object } & string>,
    change: (personaId: "ada" | "bob", action: object) =>
      act(personaId, "visitor.commons", { action }) as Promise<{ made: string } & string>,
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
      const look = lookAsVisitor(withAmounts(policy, amounts, state), yard, state, possessions());
      if (!look.ok) throw new Error("no look");
      return Object.fromEntries(
        look.entities.map(({ id, name, description }) => [id, [name, description]]),
      );
    },
    state: () => state,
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
  await change("ada", { kind: "amount-make", recipeId: "fence", times: 3 });
  expect(hands("ada")).toEqual(["10 coins", "0 logs"]);
  expect(Object.values(world.look())).toContainEqual(["fences", "A few fences."]);
  expect(await change("ada", { kind: "amount-make", recipeId: "fence", times: 1 })).toBe(
    "not-possible",
  );
  expect(["log", "coin", "fence"].map((name) => total(world.state(), name))).toEqual([11, 12, 3]);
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

  await world.change("ada", { kind: "amount-join", objectId: made, withObjectId: "flock" });
  expect(world.look()[made]).toBeUndefined();
  expect(world.state().entities.find(({ objectId }) => objectId === "flock")?.resource).toEqual({
    kind: "sheep",
    quantity: 20,
  });
  // A flock is more than anyone can carry off.
  expect(
    await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: "flock" } }),
  ).toBe("too-much");
});
