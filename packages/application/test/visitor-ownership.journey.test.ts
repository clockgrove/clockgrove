// test-tier: 0
// test-seconds: 2
// test-claim: In a world two players have been in, breaking, taking and locking away what is another's
//   is refused with the reason unless its owner said yes, the pack opens the place, or nobody owns it;
//   what is broken can be put back, and a body is harmed only as its author declared; a thing passes by
//   claim, gift, trade and lapse, each recorded with its cause and replayed the same; and in a world of
//   one player residents need the player's leave while the player needs none. A character asked to act needs
//   the yes as its visitor does, keeps what it takes up, and lends a member that names it no say; a
//   refusal names nothing the visitor cannot see. Posted stock sells at the agreed price after departure.

import type { ObjectId } from "@clockgrove/contracts";
import {
  createWorldState,
  type OwnershipPolicy,
  ownerOf,
  type VisitorIdentity,
  type WorldState,
} from "@clockgrove/domain";
import { serializeNamedRandomState, standingIn, visitorsOf } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { scenarioInput, scenarios } from "../../kernel/test/weather-needs.scenario.js";
import {
  executeWorldCommand,
  LivePartition,
  replayPartition,
  visitorView,
  type WorldCommandAppend,
  type WorldCommandStep,
  worldStateHash,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const base = await scenarioInput(scenarios.weather);
const start = base.partition.state;
const den = start.entities.find(({ objectId }) => objectId === "den-mouth")!;
const KEEPER = "subject";
const rooms = [den.spaceId, "square"];
const frames = [start.spatialFrames[0]!.frameId, "square-floor"];
const allow = "allow";
const uses = { targetUses: ["strike"], visitorUses: ["strike"], toolUses: ["strike"] };
const item = (id: string, more: object = {}) => ({ id, name: id, description: id, ...more });
const policy = {
  entrySpaceId: rooms[0],
  spaces: [
    { ...item(rooms[0]!), exits: [{ name: "out", to: "square" }] },
    { ...item("square"), exits: [{ name: "in", to: rooms[0] }] },
  ],
  entities: [
    item("jar", { ...uses, article: "the" }),
    ...["hammer", "stone", "bench"].map((id) => item(id, uses)),
    ...["box", "coins", "logs", "bell", "bag", "purse", "vase"].map((id) => item(id)),
    item(KEEPER, { ...uses, name: "Keeper", proper: true }),
    item("stranger", { targetUses: ["strike"] }),
    item("porter", { manner: { heeds: ["take", "drop", "use", "go"] } }),
  ],
  mobility: {
    archetypes: [{ id: "reference.weather", mobility: "world", container: { open: true } }],
    acceptsGifts: [KEEPER, "porter"],
    lids: [{ objectId: "bag", open: false }],
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "world",
        rules: Object.fromEntries(
          [
            ...["pickup", "drop", "give", "moveWithinSpace", "crossSpace"],
            ...["placeInContainer", "removeFromContainer"],
          ].map((rule) => [rule, allow]),
        ),
      },
    ],
  },
};
const keepers = { kind: "character", objectId: KEEPER as ObjectId } as const;
const ownership: OwnershipPolicy = {
  schemaVersion: 1,
  belongings: [
    ...["bench", "bell", "jar", "purse", "vase"].map((id) => ({
      objectId: id as ObjectId,
      owner: keepers,
    })),
    { objectId: "hammer" as ObjectId, owner: null },
  ],
  open: ["square" as never],
  claims: { standing: "stays", lapse: { afterMs: 5000, warnMs: 1000, tending: ["keep"] } },
};
const unit = (kind: string) => ({
  ...{ kind, one: kind, many: `${kind}s`, mass: 5, splits: true },
  archetypeId: "reference.weather@1",
});
const packOf = (owned: OwnershipPolicy | undefined) => ({
  ...base.pack.pack,
  policy: {
    ...base.pack.pack.policy,
    amounts: { schemaVersion: 1, kinds: [unit("coin"), unit("log")] },
    trading: { schemaVersion: 1 },
    ...(owned && { ownership: owned }),
  },
});
const [x, y] = den.pose.coordinates;
const thing = (objectId: string, more: object = {}, room = 0) => ({
  objectId,
  archetypeId: "reference.weather@1",
  spaceId: rooms[room],
  pose: {
    frameId: frames[room],
    frameVersion: 1,
    coordinates: room === 0 ? [x! + 9n, y!] : [0n, 0n],
  },
  containment: { kind: "object", capacity: 4 },
  physics: {
    movable: true,
    mass: 800,
    material: objectId === "stone" ? "stone" : "glass",
    shape: "box",
    breakable: true,
  },
  ...more,
});
const birth = createWorldState({
  ...start,
  trades: [],
  spatialFrames: [...start.spatialFrames, { ...start.spatialFrames[0]!, frameId: frames[1]! }].sort(
    (a, b) => (a.frameId < b.frameId ? -1 : 1),
  ),
  entities: [
    ...start.entities.map((entity) =>
      entity.objectId === KEEPER ? { ...thing(KEEPER), ...entity } : entity,
    ),
    ...["box", "hammer", "jar", "stone"].map((id) => thing(id)),
    ...["bell", "bench"].map((id) => thing(id, {}, 1)),
    thing("coins", { resource: { kind: "coin", quantity: 9 } }),
    thing("logs", { resource: { kind: "log", quantity: 9 } }),
    thing("purse", { resource: { kind: "coin", quantity: 5 } }),
    thing("bag"),
    thing("porter", { conversationMode: "cognitive" }),
    thing("vase", { containment: { kind: "object", capacity: 1, containerId: "bag" } }),
  ],
} as never);
const partition = {
  ...FIXTURE_SCOPE,
  ...{ tenantId: start.tenantId, worldId: start.worldId, timelineId: start.timelineId },
  ...{ partitionId: start.partitionId, spaceId: den.spaceId },
};
const visitor = (name: string) =>
  ({
    ...{ principalId: `principal-${name}`, worldMembershipId: `member-${name}`, personaId: name },
  }) as unknown as VisitorIdentity;
const [ada, bob] = [visitor("ada"), visitor("bob")];

/** A world whose acts are journaled, live and folded whole alike, under the pack's word on owners. */
class World {
  warningActHash: string | undefined;
  warningId: string | undefined;
  readonly live: LivePartition;
  readonly journal: { readonly type: string; readonly payload: Record<string, unknown> }[] = [];
  readonly behavior;

  constructor(
    owned: OwnershipPolicy | undefined,
    readonly initial = birth,
    readonly map = policy,
  ) {
    this.behavior = packOf(owned);
    this.live = new LivePartition({
      state: this.initial,
      schedules: base.schedules,
      randomState: serializeNamedRandomState(base.randomState),
    });
  }

  get state() {
    return this.live.document.state;
  }

  /**
   * What a visitor, a character by its id, or, for `null`, the world itself does: the refusal, or "".
   * A visitor's plain command may name another as its actor.
   */
  async act(by: VisitorIdentity | string | null, type: string, payload: object, named?: string) {
    const who = by !== null && typeof by === "object" ? by : undefined;
    const { live, behavior, state, map: policy } = this;
    const { revision } = live.head;
    const request = fixtureRequest(
      partition,
      `act-${this.journal.length}-${type}${"confirmCommandId" in payload ? "-yes" : ""}`,
      [],
    );
    const person = { callerKind: "person", authentication: { method: "issuer-token" } };
    const view = who?.personaId ? visitorView(state, who, []) : undefined;
    const attribution = {
      ...request.command.attribution,
      ...(by === null ? {} : { effectiveActorId: named ?? who?.personaId ?? by }),
      ...who,
    };
    let append!: WorldCommandAppend;
    const inputs = { ...request.authorityDecision.inputs, ...person, ...who };
    await executeWorldCommand(
      {
        ...request,
        ...(who && {
          authorization: { ...request.authorization, ...person, principalId: who.principalId },
          authorityDecision: {
            ...request.authorityDecision,
            inputs: { ...inputs, grants: ["runtime:world-command"] },
          },
        }),
        command: {
          ...request.command,
          ...{
            schemaVersion: 1,
            type,
            payload: { schemaVersion: 1, ...payload },
          },
          ...{ expected: { partitionRevision: revision }, attribution },
        },
      } as never,
      {
        behavior: { behaviorFor: async () => behavior, visitorPolicyFor: async () => policy },
        ...(who && {
          visitors: {
            contentHash: behavior.contentHash,
            policy,
            spaceDefinitions: rooms.map((id, index) => ({
              ...{ id, version: 1, parent: null, frame: { frameId: frames[index] } },
            })),
          },
        }),
        journal: {
          executeWorldCommand: async (_: unknown, run: WorldCommandStep) => {
            append = run({
              ...{
                warningActHash: this.warningActHash,
                document: live.document,
                live,
                schedules: [],
                revision,
              },
              coveredHeadSequence: BigInt(this.journal.length),
              packContentHash: behavior.contentHash,
              holdings: {
                possessions: view?.possessions ?? visitorsOf(state).held(),
                presentPersonas: view?.beside.map(({ personaId }) => personaId) ?? [],
              },
              ...(view && { visitorAnchor: standingIn(view.body), visitorSenses: view.senses }),
            } as never);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    live.settle(append.outcome === "committed");
    this.warningActHash = undefined;
    this.warningId = undefined;
    if (append.outcome !== "committed") {
      const { refusal } = append.stableResult as {
        refusal: { code: string; reason?: string; actHash?: string };
      };
      if (refusal.actHash) {
        this.warningActHash = refusal.actHash;
        this.warningId = request.command.commandId;
      }
      return `${refusal.code}: ${refusal.reason ?? JSON.stringify(refusal)}`;
    }
    for (const event of append.events)
      this.journal.push({
        ...structuredClone(event),
        attribution: { ...event.attribution, ...attribution },
        partitionSequence: BigInt(this.journal.length) + 1n,
      } as never);
    return "";
  }

  readonly hand = (by: VisitorIdentity, kind: string, objectId: string, more: object = {}) =>
    this.act(by, "visitor.mobility", { action: { kind, objectId, ...more } });
  async confirmedStrike(targetId: string) {
    expect(await this.strike(ada, targetId)).toContain("confirmation-required");
    return this.act(ada, "visitor.use", {
      toolId: "hammer",
      targetId,
      use: "strike",
      confirmCommandId: this.warningId,
    });
  }
  readonly strike = (by: VisitorIdentity, targetId: string) =>
    this.act(by, "visitor.use", { toolId: "hammer", targetId, use: "strike" });
  readonly say = (by: VisitorIdentity, kind: string, more: object) =>
    this.act(by, "visitor.commons", { action: { kind, ...more } });

  readonly ask = (by: VisitorIdentity, action: object) =>
    this.act(by, "visitor.ask", { characterId: "porter", action });

  thing(id: string) {
    return this.state.entities.find(({ objectId }) => objectId === id)!;
  }

  owner(id: string) {
    const found = ownerOf(this.state, this.behavior.policy.ownership, id);
    return found && [found.owner && Object.values(found.owner)[1], found.by];
  }

  /** The journal alone, folded from birth, leaves the same world. */
  async replays() {
    const { journal } = this;
    const { stateHash } = await replayPartition(
      partition as never,
      { state: this.initial, coveredPartitionSequence: 0n },
      BigInt(journal.length),
      {
        events: {
          readPartition: async (
            _: unknown,
            { from = 1n, to = 0n }: { from?: bigint; to?: bigint },
          ) => journal.slice(Number(from) - 1, Number(to)),
        },
      } as never,
    );
    expect(stateHash).toBe(worldStateHash(this.state));
  }
}

/** A world Ada and Bob have both come into. */
async function town(owned = ownership) {
  const world = new World(owned);
  for (const one of [ada, bob]) expect(await world.act(one, "visitor.join", {})).toBe("");
  return world;
}
const persona = (one: VisitorIdentity) => ({ kind: "persona", personaId: one.personaId });

it("returns a jar to its owner's household but refuses taking it back out", async () => {
  const family = { kind: "household", householdId: "keepers" } as const;
  const world = await town({
    ...ownership,
    households: [{ id: family.householdId, members: [KEEPER] }],
    belongings: [...ownership.belongings!, { objectId: "box" as ObjectId, owner: family }],
  });
  const box = { containerId: "box" };
  expect(
    await world.act(KEEPER, "object.allow", {
      actorId: KEEPER,
      objectId: "jar",
      to: persona(ada),
      allowed: true,
    }),
  ).toBe("");
  expect(await world.hand(ada, "pickup", "jar")).toBe("");
  expect(
    await world.act(KEEPER, "object.allow", {
      actorId: KEEPER,
      objectId: "jar",
      to: persona(ada),
      allowed: false,
    }),
  ).toBe("");
  expect(await world.hand(ada, "placeInContainer", "jar", box)).toBe("");
  expect(world.thing("jar").containment?.containerId).toBe("box");
  expect(await world.hand(ada, "removeFromContainer", "jar", box)).toBe(
    "not-yours: The jar belongs to Keeper, who has not said you may. You could ask them first.",
  );
  expect(world.thing("jar").containment?.containerId).toBe("box");
  expect(await world.act(ada, "containment.put", { objectId: "purse", ...box })).toBe("");
  expect(world.thing("purse").containment?.containerId).toBe("box");
  await world.replays();
});

it("refuses harm to another's thing, with the reason, until its owner says yes", async () => {
  const world = await town();
  const theirs = "not-yours: The jar belongs to Keeper, who has not said you may.";
  expect(await world.hand(ada, "pickup", "jar")).toContain(theirs);
  expect(await world.strike(ada, "jar")).toContain(theirs);
  expect(await world.hand(ada, "placeInContainer", "jar", { containerId: "box" })).toContain(
    theirs,
  );
  // The same rule meets a player's plain command.
  const put = { objectId: "jar", containerId: "box" };
  const plainly = `precondition-failed: jar belongs to ${KEEPER}, who has not said you may.`;
  expect(await world.act(ada, "containment.put", put)).toBe(plainly);
  // Nobody's, or everyone's by the pack's word: anyone may.
  expect(await world.hand(ada, "pickup", "stone")).toBe("");
  expect(await world.say(ada, "own-claim", { objectId: "hammer" })).toContain("policy-denied");

  // The keeper's own yes, to Ada alone and until it is taken back.
  const say = (to: VisitorIdentity, allowed: boolean) => ({
    ...{ actorId: KEEPER, objectId: "jar", to: persona(to), allowed },
  });
  expect(await world.act("stranger", "object.allow", say(bob, true))).toContain(
    "precondition-failed: Only",
  );
  expect(await world.act(KEEPER, "object.allow", say(ada, true))).toBe("");
  expect(await world.strike(bob, "jar")).toContain(theirs);
  expect(await world.confirmedStrike("jar")).toBe("");
  expect(world.thing("jar").useCondition).toMatchObject({ broken: true });
  expect(await world.act(KEEPER, "object.allow", say(ada, false))).toBe("");
  expect(await world.hand(ada, "pickup", "jar")).toContain(theirs);

  // The second rule: what was broken is on record, and the world's owner puts it back.
  expect(await world.act(KEEPER, "object.restore", { objectId: "jar" })).not.toBe("");
  expect(await world.act(null, "object.restore", { objectId: "jar" })).toBe("");
  expect(world.thing("jar").useCondition).toBeUndefined();
  await world.replays();
});

it("asks the yes of a visitor and of the character they ask, whose is what it takes up", async () => {
  const world = await town();
  const yes = (to: object) =>
    world.act(KEEPER, "object.allow", { actorId: KEEPER, objectId: "jar", to, allowed: true });
  const strike = { kind: "use", toolId: "hammer", targetId: "jar", use: "strike" };
  // The porter's leave is not Ada's.
  expect(await yes({ kind: "character", objectId: "porter" })).toBe("");
  expect(await world.ask(ada, strike)).toContain("not-yours: The jar belongs to Keeper");
  expect(await yes(persona(ada))).toBe("");
  expect(await world.ask(ada, strike)).toContain("confirmation-required");
  expect(
    await world.act(ada, "visitor.ask", {
      characterId: "porter",
      action: strike,
      confirmCommandId: world.warningId,
    }),
  ).toBe("");
  // What it takes up is nobody's no longer, until it puts it down again.
  expect(world.owner("stone")).toBeUndefined();
  expect(await world.ask(ada, { kind: "take", objectId: "stone" })).toBe("");
  expect(world.owner("stone")).toEqual(["porter", "kept"]);
  expect(await world.ask(ada, { kind: "drop", objectId: "stone" })).toBe("");
  expect(world.owner("stone")).toBeUndefined();
  await world.replays();
});

it("lets a character sent for another's thing bring it only by a yes that stands when they are there", async () => {
  const { open: _open, ...shut } = ownership;
  const allow = (to: object, allowed = true) => ({
    ...{ actorId: KEEPER, objectId: "bell", to, allowed },
  });
  const porter = { kind: "character", objectId: "porter" };
  /** What came of sending the porter for the bell, and where it is, with what the keeper says before and since. */
  const fetched = async (owned: OwnershipPolicy, before: object[], since: object[] = []) => {
    const world = await town(owned);
    const say = async (yes: object) =>
      expect(await world.act(KEEPER, "object.allow", yes)).toBe("");
    for (const yes of before) await say(yes);
    const task = { kind: "take", objectId: "bell" };
    const order = { characterId: "porter", place: "square", task, word: "return" };
    expect(await world.act(ada, "visitor.order", order)).toBe("");
    for (const yes of since) await say(yes);
    const targetTime = world.state.simulationTime + 1_200_000n;
    const until = { targetTime, maxInputs: 1000, maxEvents: 1000 };
    expect(await world.act(null, "world.advance", until)).toBe("");
    await world.replays();
    return [world.state.orders?.[0]?.outcome?.result, world.thing("bell").spaceId];
  };
  const both = [allow(persona(ada)), allow(porter)];
  const [kept, brought] = [
    ["refused", "square"],
    ["done", den.spaceId],
  ];
  expect(await fetched(shut, [])).toEqual(kept);
  expect(await fetched(shut, [allow(persona(ada))])).toEqual(kept);
  expect(await fetched(shut, both)).toEqual(brought);
  expect(await fetched(shut, [], both)).toEqual(brought);
  expect(await fetched(shut, both, [allow(persona(ada), false)])).toEqual(kept);
  expect(await fetched(ownership, [])).toEqual(brought);
});

it("names nothing a visitor cannot see in refusing them", async () => {
  const world = await town();
  const told = await world.hand(ada, "pickup", "bag");
  expect(told).toContain("not-yours: Not all of that is yours");
  expect(told).not.toMatch(/vase|Keeper/u);
});

it("gives a member no say by the character they name, nor by having no persona", async () => {
  const world = await town();
  const put = { objectId: "jar", containerId: "box" };
  const refused = "precondition-failed: jar belongs to subject, who has not said you may.";
  expect(await world.act(ada, "containment.put", put, KEEPER)).toBe(refused);
  const { personaId: _none, ...nameless } = ada;
  const nobody = nameless as VisitorIdentity;
  const retire = { objectId: "jar", disposition: "discard" };
  expect(await world.act(nobody, "object.retire", retire, "member")).toBe(refused);
  expect(await world.act(nobody, "object.retire", { ...retire, objectId: "stone" }, "member")).toBe(
    "",
  );
  // The character itself still may.
  expect(await world.act(KEEPER, "containment.put", put)).toBe("");
});

it("settles no visitors' trade of a third's goods once the yes is taken back", async () => {
  const world = await town();
  const say = (allowed: boolean) => ({
    actorId: KEEPER,
    objectId: "purse",
    to: persona(ada),
    allowed,
  });
  expect(await world.act(KEEPER, "object.allow", say(true))).toBe("");
  expect(await world.hand(ada, "pickup", "purse")).toBe("");
  expect(await world.hand(bob, "pickup", "logs")).toBe("");
  const offer = { to: "bob", give: "coin", giveQuantity: 2, want: "log", wantQuantity: 1 };
  expect(await world.say(ada, "trade-offer", offer)).toBe("");
  expect(await world.act(KEEPER, "object.allow", say(false))).toBe("");
  const { tradeId } = world.state.trades![0]!;
  expect(await world.say(bob, "trade-accept", { tradeId })).toContain("not-yours");
  expect(await world.say(ada, "trade-offer", offer)).toContain("not-yours");
});

it("lapses a claimed amount and what was divided from it together", async () => {
  const world = await town();
  expect(await world.hand(ada, "pickup", "logs")).toBe("");
  expect(await world.say(ada, "own-claim", { objectId: "logs" })).toBe("");
  expect(await world.say(ada, "amount-divide", { objectId: "logs", quantity: 2 })).toBe("");
  const part = world.state.entities.find(({ partOf }) => partOf === "logs")!.objectId;
  expect(world.owner(part)).toEqual(["ada", "claim"]);
  const targetTime = start.simulationTime + 6000n;
  const until = { targetTime, maxInputs: 100, maxEvents: 1000 };
  expect(await world.act(null, "world.advance", until)).toBe("");
  expect(["logs", part].map((id) => world.owner(id))).toEqual([
    [null, "lapse"],
    [null, "lapse"],
  ]);
  await world.replays();
});

it("lets anyone act where the pack opens the place, and on no body its author did not declare", async () => {
  const world = await town();
  expect(await world.hand(ada, "pickup", "hammer")).toBe("");
  // The keeper's body is declared, so a blow is under the pack's rule alone.
  expect(await world.confirmedStrike(KEEPER)).toBe("");
  expect(await world.act(ada, "visitor.move", { exit: "out" })).toBe("");
  expect(await world.confirmedStrike("bench")).toBe("");
  expect(await world.hand(ada, "pickup", "bell")).toBe("");
  expect(world.owner("bell")).toEqual([KEEPER, "pack"]);
  await world.replays();
});

it("keeps unclaimed gifts with the player or resident who received them after drop", async () => {
  for (const resident of [false, true]) {
    const world = await town();
    const objectId = "stone";
    expect(await world.hand(ada, "pickup", objectId)).toBe("");
    const recipient = resident ? { kind: "character", objectId: "porter" } : persona(bob);
    expect(await world.hand(ada, "give", objectId, { recipient })).toBe("");
    if (resident) {
      expect(await world.ask(ada, { kind: "drop", objectId })).toBe("");
    } else {
      expect(world.owner(objectId)).toBeUndefined();
      expect(
        await world.act(bob, "visitor.mobility", {
          action: { kind: "accept-gift", giftId: world.state.gifts![0]!.id },
        }),
      ).toBe("");
      expect(await world.hand(bob, "drop", objectId)).toBe("");
    }
    expect(world.owner(objectId)).toEqual([resident ? "porter" : "bob", "gift"]);
    expect(await world.say(ada, "own-claim", { objectId })).toContain("not-yours");
    await world.replays();
  }
});

it("gives both parties title to previously unclaimed goods and payment", async () => {
  const world = await town();
  expect(await world.hand(ada, "pickup", "logs")).toBe("");
  expect(await world.hand(bob, "pickup", "coins")).toBe("");
  const offer = { to: "bob", give: "log", giveQuantity: 4, want: "coin", wantQuantity: 9 };
  expect(await world.say(ada, "trade-offer", offer)).toBe("");
  const { tradeId } = world.state.trades![0]!;
  expect(await world.say(bob, "trade-accept", { tradeId })).toBe("");
  const part = world.state.entities.find(({ partOf }) => partOf === "logs")!;
  expect(world.owner(part.objectId)).toEqual(["bob", "trade"]);
  expect(world.owner("coins")).toEqual(["ada", "trade"]);
  expect(world.owner("logs")).toBeUndefined();
  await world.replays();
});

it("passes a thing by claim, gift, trade and lapse, each with its cause", async () => {
  const world = await town();
  // The first rule: what a player claimed is harmed only with their yes.
  expect(await world.hand(ada, "pickup", "stone")).toBe("");
  expect(await world.say(ada, "own-claim", { objectId: "stone" })).toBe("");
  expect(world.owner("stone")).toEqual(["ada", "claim"]);
  expect(await world.hand(ada, "drop", "stone")).toBe("");
  expect(await world.strike(bob, "stone")).toContain("belongs to another player");
  expect(await world.say(bob, "own-allow", { objectId: "stone", to: "bob" })).toContain(
    "not-yours",
  );
  expect(await world.say(ada, "own-allow", { objectId: "stone", to: "bob" })).toBe("");
  expect(await world.hand(bob, "pickup", "stone")).toBe("");
  expect(world.owner("stone")).toEqual(["ada", "claim"]);
  expect(await world.hand(bob, "give", "stone", { recipient: persona(ada) })).toBe("");
  expect(
    await world.act(ada, "visitor.mobility", {
      action: { kind: "accept-gift", giftId: world.state.gifts![0]!.id },
    }),
  ).toBe("");
  // Given by its owner it is the other's, and with it went the yes.
  expect(await world.hand(ada, "give", "stone", { recipient: persona(bob) })).toBe("");
  expect(
    await world.act(bob, "visitor.mobility", {
      action: { kind: "accept-gift", giftId: world.state.gifts![0]!.id },
    }),
  ).toBe("");
  expect(world.owner("stone")).toEqual(["bob", "gift"]);
  expect(world.thing("stone").ownership).not.toHaveProperty("allows");
  expect(await world.hand(bob, "give", "stone", { recipient: keepers })).toBe("");
  expect(world.owner("stone")).toEqual([KEEPER, "gift"]);

  // Some of each other's goods: what was handed over is the other's by the trade, the rest is not.
  for (const [one, goods] of [
    [ada, "logs"],
    [bob, "coins"],
  ] as const) {
    expect(await world.hand(one, "pickup", goods)).toBe("");
    expect(await world.say(one, "own-claim", { objectId: goods })).toBe("");
  }
  const offer = { to: "bob", give: "log", giveQuantity: 4, want: "coin", wantQuantity: 9 };
  expect(await world.say(ada, "trade-offer", offer)).toBe("");
  const { tradeId } = world.state.trades![0]!;
  expect(await world.say(bob, "trade-accept", { tradeId })).toBe("");
  const part = world.state.entities.find(({ partOf }) => partOf === "logs")!;
  expect([part.objectId, "logs", "coins"].map((id) => world.owner(id))).toEqual([
    ["bob", "trade"],
    ["ada", "claim"],
    ["ada", "trade"],
  ]);

  // One is tended and the others are not: only theirs lapse, to nobody.
  const until = (ms: bigint) => ({
    ...{ targetTime: start.simulationTime + ms, maxInputs: 100, maxEvents: 1000 },
  });
  expect(await world.act(null, "world.advance", until(3000n))).toBe("");
  expect(await world.say(ada, "own-keep", { objectId: "logs" })).toBe("");
  expect(await world.act(null, "world.advance", until(6000n))).toBe("");
  expect(["logs", "coins"].map((id) => world.owner(id))).toEqual([
    ["ada", "claim"],
    [null, "lapse"],
  ]);
  const lapsed = world.journal.filter(({ type }) => type === "claim.lapsed");
  expect(lapsed).toHaveLength(2);
  expect(await world.say(ada, "own-release", { objectId: "logs" })).toBe("");
  expect(world.owner("logs")).toEqual([null, "release"]);
  await world.replays();
});

it("guards a lone player's claim against a resident command until allowed", async () => {
  const world = new World(ownership);
  const objectId = "stone";
  expect(await world.act(ada, "visitor.join", {})).toBe("");
  expect(await world.say(ada, "own-claim", { objectId })).toBe("");
  const take = () => world.act("porter", "containment.put", { objectId, containerId: "porter" });
  const refused = "precondition-failed: stone belongs to";
  expect(
    await world.act("porter", "object.retire", { objectId, disposition: "discard" }),
  ).toContain(refused);
  expect(await take()).toContain(refused);
  expect(world.thing(objectId).containment?.containerId).toBeUndefined();
  expect(await world.say(ada, "own-allow", { objectId, to: "porter" })).toBe("");
  expect(await take()).toBe("");
  expect(world.thing(objectId).containment?.containerId).toBe("porter");
  await world.replays();
});

it("asks no consent of the lone player for residents' things", async () => {
  const run = async (owned: OwnershipPolicy | undefined) => {
    const world = new World(owned);
    const told = [
      await world.act(ada, "visitor.join", {}),
      await world.hand(ada, "pickup", "hammer"),
      await world.confirmedStrike("jar"),
      await world.hand(ada, "pickup", "jar"),
      await world.hand(ada, "placeInContainer", "jar", { containerId: "box" }),
      await world.act(ada, "visitor.move", { exit: "out" }),
      await world.confirmedStrike("bench"),
    ];
    await world.replays();
    return { told, state: worldStateHash(world.state as WorldState) };
  };
  const owned = await run(ownership);
  expect(owned.told).toEqual(["", "", "", "", "", "", ""]);
  expect(owned).toEqual(await run(undefined));
});

it("settles an away stall at the posted price after its owner leaves", async () => {
  const receiveId = "basket";
  const world = new World(
    ownership,
    createWorldState({
      ...birth,
      entities: [
        ...birth.entities.map((row) =>
          // Stock, till and basket survive being put down, unlike the town's glassware.
          row.objectId === "logs" || row.objectId === "coins"
            ? {
                ...row,
                physics: { ...row.physics, material: "oak", breakable: false },
                ...(row.objectId === "logs" && { resource: { kind: "log", quantity: 2 } }),
              }
            : row,
        ),
        thing("empty", { resource: { kind: "log", quantity: 1 } }),
        thing("knife"),
        thing(receiveId, {
          physics: { ...thing(receiveId).physics, material: "oak", breakable: false },
          resource: { kind: "log", quantity: 7 },
        }),
      ],
    } as never),
    {
      ...policy,
      entities: [
        ...policy.entities,
        item(receiveId),
        item("empty", { targetUses: ["consume"], visitorUses: ["consume"] }),
        item("knife", { toolUses: ["consume"] }),
      ],
    },
  );
  Object.assign(world.behavior.policy, {
    shops: { schemaVersion: 1, money: "coin", listings: [] },
  });
  for (const one of [ada, bob]) expect(await world.act(one, "visitor.join", {})).toBe("");
  const eat = { toolId: "knife", targetId: "empty", use: "consume" };
  expect(await world.act(bob, "visitor.use", eat)).toContain("confirmation-required");
  expect(await world.act(bob, "visitor.use", { ...eat, confirmCommandId: world.warningId })).toBe(
    "",
  );
  expect(world.thing("empty")).toMatchObject({
    resource: { quantity: 0 },
    useCondition: { consumed: true },
  });
  expect(await world.hand(bob, "pickup", "empty")).toBe("");
  expect(await world.hand(bob, "pickup", receiveId)).toBe("");
  const consent = (allowed: boolean) =>
    world.act(KEEPER, "object.allow", {
      actorId: KEEPER,
      objectId: "purse",
      to: persona(bob),
      allowed,
    });
  expect(await consent(true)).toBe("");
  expect(await world.hand(bob, "pickup", "purse")).toBe("");
  const post = { stockId: "logs", tillId: "coins", unitPrice: 2 };
  const buy = { stockId: "logs", purseId: "purse", receiveId, unitPrice: 2 };
  for (const objectId of ["logs", "coins"]) {
    expect(await world.hand(ada, "pickup", objectId)).toBe("");
    expect(await world.say(ada, "own-claim", { objectId })).toBe("");
    expect(await world.hand(ada, "drop", objectId)).toBe("");
  }
  for (const id of ["logs", "coins"]) {
    expect(world.thing(id)).toMatchObject({ spaceId: den.spaceId });
    expect(world.thing(id).heldBy).toBeUndefined();
    expect(world.owner(id)).toEqual(["ada", "claim"]);
  }
  expect(await world.say(bob, "stall-post", post)).toContain("stall-unavailable");
  expect(await world.say(ada, "stall-post", post)).toBe("");
  expect(await world.say(bob, "stall-withdraw", {})).toContain("stall-unavailable");
  expect(await world.say(ada, "stall-withdraw", {})).toBe("");
  expect(world.state.stalls).toBeUndefined();
  expect(await world.say(ada, "stall-post", { ...post, unitPrice: 1 })).toBe("");
  expect(await world.say(ada, "stall-post", post)).toBe("");
  expect(world.state.stalls).toHaveLength(1);
  expect(await world.act(ada, "visitor.leave", {})).toBe("");
  const balances = () =>
    ["logs", receiveId, "coins", "purse"].map((id) => world.thing(id).resource?.quantity);
  expect(await consent(false)).toBe("");
  expect(await world.say(bob, "stall-buy", buy)).toContain("stall-unavailable");
  expect(await consent(true)).toBe("");
  expect(await world.say(bob, "stall-buy", { ...buy, receiveId: "empty" })).toContain(
    "stall-unavailable",
  );
  expect(world.thing("empty").resource?.quantity).toBe(0);
  expect(balances()).toEqual([2, 7, 9, 5]);
  const before = world.journal.length;
  expect(await world.say(bob, "stall-buy", { ...buy, unitPrice: 1 })).toContain(
    "stall-unavailable",
  );
  expect(balances()).toEqual([2, 7, 9, 5]);
  expect(await world.say(bob, "stall-buy", buy)).toBe("");
  expect(world.journal.slice(before)).toMatchObject([
    {
      type: "visitor.commons",
      payload: {
        fact: { action: "stall-buy", buyerId: "bob", stall: { personaId: "ada", unitPrice: 2 } },
      },
    },
  ]);
  expect(balances()).toEqual([1, 8, 11, 3]);
  expect(await world.say(bob, "stall-buy", buy)).toBe("");
  expect(world.state.stalls).toBeUndefined();
  expect(await world.say(bob, "stall-buy", buy)).toContain("stall-unavailable");
  expect(balances()).toEqual([0, 9, 13, 1]);
  expect(world.owner(receiveId)).toEqual(["bob", "trade"]);
  expect(await world.hand(bob, "drop", receiveId)).toBe("");
  expect(world.owner(receiveId)).toEqual(["bob", "trade"]);
  await world.replays();
});

async function workshop(occupied = false) {
  const room = {
    spaceId: "square",
    fromSpaceId: den.spaceId,
    exit: "east",
    returnExit: "west",
    name: "Copper Workshop",
    description: "Four walls.",
    entry: "open",
    admitted: [],
  };
  const initial = createWorldState({
    ...birth,
    ...(occupied && {
      claims: [
        {
          place: "space",
          id: "square",
          tendedAt: birth.simulationTime,
          tendedBy: ada.personaId,
          act: "claim",
          warnAt: birth.simulationTime + 4000n,
          deadline: birth.simulationTime + 5000n,
          standing: "clears",
        },
      ],
    }),
    entities: birth.entities.filter((entity) => occupied || entity.spaceId !== "square"),
    commons: {
      owners: [{ spaceId: "square", personaIds: [ada.personaId] }],
      rooms: [room],
      consumed: [],
      objects: [],
      settings: [],
      proposals: [],
      made: 0,
      proposed: 0,
    },
  } as never);
  const map = {
    ...policy,
    spaces: [
      { ...item(den.spaceId), exits: [] },
      { ...item("square", { name: "Old Lot" }), exits: [] },
    ],
    commons: {
      builderRoles: [],
      residentRoles: [],
      claimable: [],
      lots: ["square"],
      materials: [],
      recipes: [],
      settings: [],
      quorum: 1,
      claims: { standing: "clears" },
    },
  };
  const world = new World(ownership, initial, map);
  expect(await world.act(ada, "visitor.join", {})).toBe("");
  return world;
}

it("visitor names the shown room to walk and give it up", async () => {
  const world = await workshop();
  expect(await world.act(ada, "visitor.move", { exit: "Copper Workshop" })).toBe("");
  expect(standingIn(visitorView(world.state, ada, []).body)).toBe("square");
  expect(await world.act(ada, "visitor.move", { exit: "west" })).toBe("");
  expect(await world.say(ada, "release", { spaceId: "Copper Workshop" })).toBe("");
  expect(world.state.commons?.rooms).toEqual([]);
});

it("visitor names the shown room when sending a resident", async () => {
  const world = await workshop();
  expect(await world.ask(ada, { kind: "go", exit: "Copper Workshop" })).toBe("");
  expect(world.thing("porter").spaceId).toBe("square");
});

it.each(["Old Lot", "Copper Workshop", "square"])(
  "visitor names an occupied lot by %s",
  async (spaceId) => {
    const world = await workshop(true);
    expect(await world.say(ada, "release", { spaceId })).toBe("");
    expect(world.state.commons?.owners).toEqual([]);
    expect(world.state.commons?.rooms.map((room) => room.spaceId)).toEqual(["square"]);
    expect(world.thing("bell").spaceId).toBe("square");
  },
);

it("visitor names a heard resident to allow use of distant property", async () => {
  const world = new World(ownership, birth, {
    ...policy,
    entities: policy.entities.map((entity) =>
      entity.id === "porter" ? { ...entity, name: "Robin", discoverBy: "listen" } : entity,
    ),
  });
  expect(await world.act(ada, "visitor.join", {})).toBe("");
  const objectId = "stone";
  expect(await world.say(ada, "own-claim", { objectId })).toBe("");
  expect(await world.hand(ada, "pickup", objectId)).toBe("");
  expect(await world.act(ada, "visitor.move", { exit: "out" })).toBe("");
  expect(await world.hand(ada, "drop", objectId)).toBe("");
  expect(await world.act(ada, "visitor.move", { exit: "in" })).toBe("");
  expect(world.thing(objectId).spaceId).toBe("square");
  expect(await world.act(ada, "visitor.sense", { action: { kind: "listen" } })).toBe("");
  expect(await world.say(ada, "own-allow", { objectId, to: "Robin" })).toBe("");
  expect(ownerOf(world.state, ownership, objectId)?.allows).toEqual([
    { kind: "character", objectId: "porter" },
  ]);
});
