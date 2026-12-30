// test-tier: 0
// test-seconds: 4
// test-claim: Over a long random run of guest acts the live world, its replay from birth, its replay
//   from a snapshot and a timeline cut from any point hold the visitors, held things, flames and
//   finds the per-visitor replay gave, and what a visitor changed reads the same to another visitor,
//   to a character's act and to a rule, a pack's thing is never taken for a brought one, and who has died stays while any visitor knows of them.
//   Same-room recalls respect movement bindings and restore the floor after a direct put.

import type { ObjectId, TimelineId } from "@clockgrove/contracts";
import { createWorldState, type VisitorIdentity, type WorldState } from "@clockgrove/domain";
import {
  BROUGHT_ARCHETYPES,
  evaluateRules,
  LiveWorld,
  lookAsVisitor,
  lookAsVisitorOnLiveWorld,
  recordDiscovery,
  sensesOf,
  serializeNamedRandomState,
  standingIn,
  type VisitorMap,
  visitorsOf,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { scenarioInput, scenarios } from "../../kernel/test/weather-needs.scenario.js";
import { parseVisitorPolicy } from "../../world-pack-sdk/src/index.js";
import {
  createPartitionSnapshot,
  encodePartitionState,
  executeWorldCommand,
  LivePartition,
  loadPartitionSnapshot,
  type PartitionSnapshotPorts,
  readdressBranchState,
  replayPartition,
  type SnapshotRef,
  visitorView,
  type WorldCommandAppend,
  type WorldCommandStep,
  worldStateHash,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const base = await scenarioInput(scenarios.weather);
const behavior = base.pack.pack;
const start = base.partition.state;
const den = start.entities.find(({ objectId }) => objectId === "den-mouth")!;
const [x, y] = den.pose.coordinates;
const rooms = [den.spaceId, "yard", "cellar"];
const frames = [start.spatialFrames[0]!.frameId, "yard-floor", "cellar-floor"];
const allow = "allow";
const uses = { targetUses: ["strike"], visitorUses: ["strike"], toolUses: ["strike"] };
const CARRIED = ["hammer", "lamp", "candle", "stone"];
const item = (id: string, more: object = {}) => ({ id, name: id, description: id, ...more });
const policy = {
  entrySpaceId: rooms[0],
  spaces: [
    { ...item(rooms[0]!), exits: [{ name: "north", to: "yard" }] },
    {
      ...item("yard"),
      exits: [
        { name: "south", to: rooms[0] },
        { name: "down", to: "cellar" },
      ],
    },
    { ...item("cellar"), dark: true, exits: [{ name: "up", to: "yard" }] },
  ],
  entities: [
    item("hammer", uses),
    item("lamp", { light: { flame: true, heat: true } }),
    item("candle", { light: { flame: true, heat: true } }),
    item("stone", uses),
    item("bag"),
    item("coin", { discoverBy: "touch" }),
    item("bell", { discoverBy: "listen" }),
  ],
  mobility: {
    archetypes: [{ id: "reference.weather", mobility: "world", container: { open: true } }],
    acceptsGifts: [],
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
  },
};
const thing = (objectId: string, room = 0) => ({
  objectId,
  archetypeId: "reference.weather@1",
  spaceId: rooms[room],
  pose: {
    frameId: frames[room],
    frameVersion: 1,
    coordinates: room === 0 ? [x! + 9n, y!] : [0n, 0n],
  },
  containment: { kind: "object", capacity: 4 },
  physics: { movable: true, mass: 320, material: "oak", shape: "box", breakable: false },
});
const birth = createWorldState({
  ...start,
  spatialFrames: [
    ...start.spatialFrames,
    ...frames.slice(1).map((frameId) => ({ ...start.spatialFrames[0]!, frameId })),
  ].sort((a, b) => (a.frameId < b.frameId ? -1 : 1)),
  entities: [
    ...start.entities,
    ...["hammer", "lamp", "stone", "bag"].map((id) => thing(id)),
    ...["candle", "coin"].map((id) => thing(id, 1)),
    thing("bell", 2),
  ],
} as never);
const partition = {
  ...FIXTURE_SCOPE,
  tenantId: start.tenantId,
  worldId: start.worldId,
  timelineId: start.timelineId,
  partitionId: start.partitionId,
  spaceId: den.spaceId,
};
const visitor = (name: string, persona = name) =>
  ({
    principalId: `principal-${name}`,
    worldMembershipId: `member-${name}`,
    personaId: persona,
  }) as unknown as VisitorIdentity;
const ada = visitor("ada");
const bob = visitor("bob");
// Two people may play one persona: what they hold is shared, and where they stand and what they
// found are not.
const crowd = [ada, bob, visitor("cy"), visitor("dee", "cy")];

interface Recorded {
  readonly partitionSequence: bigint;
  readonly eventId: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly attribution: VisitorIdentity;
}

/** A place its owner keeps live, and the journal of what was done there. */
class Place {
  readonly live: LivePartition;
  readonly journal: Recorded[] = [];

  constructor(
    readonly name: string,
    private readonly born: WorldState,
    private readonly visitorPolicy: object = policy,
  ) {
    this.live = new LivePartition({
      state: born,
      schedules: base.schedules,
      randomState: serializeNamedRandomState(base.randomState),
    });
  }

  get state() {
    return this.live.document.state;
  }

  get head() {
    return BigInt(this.journal.length);
  }

  /** `by` a visitor, or else by `actor`, a character of the world. */
  async act(
    type: string,
    payload: object,
    by?: VisitorIdentity,
    actor = "subject",
  ): Promise<WorldCommandAppend> {
    const { live } = this;
    const { revision } = live.head;
    const id = `${this.name}-${this.journal.length}-${type}`;
    const request = fixtureRequest({ ...partition, timelineId: this.born.timelineId }, id, []);
    const grants = ["runtime:world-command"];
    const person = { callerKind: "person", authentication: { method: "issuer-token" } };
    const brought = this.journal
      .filter((e) => e.type === "visitor.brought")
      .map((e) => e.payload as unknown as { objectId: ObjectId });
    const view = by && visitorView(this.state, by, brought);
    const attribution = {
      ...request.command.attribution,
      effectiveActorId: by?.personaId ?? actor,
      ...by,
    };
    let append!: WorldCommandAppend;
    await executeWorldCommand(
      {
        ...request,
        ...(by && {
          authorization: { ...request.authorization, ...person, principalId: by.principalId },
          authorityDecision: {
            ...request.authorityDecision,
            inputs: { ...request.authorityDecision.inputs, ...person, ...by, grants },
          },
        }),
        command: {
          ...request.command,
          schemaVersion: 1,
          type,
          payload: { schemaVersion: 1, ...payload },
          expected: { partitionRevision: revision },
          attribution,
        },
      } as never,
      {
        behavior: {
          behaviorFor: async () => behavior,
          visitorPolicyFor: async () => this.visitorPolicy,
        },
        ...(by && {
          visitors: {
            contentHash: behavior.contentHash,
            spaceDefinitions: rooms.map((room, index) => ({
              id: room,
              version: 1,
              parent: null,
              frame: { frameId: frames[index] },
            })),
            policy: this.visitorPolicy,
          },
        }),
        journal: {
          executeWorldCommand: async (_: unknown, run: WorldCommandStep) => {
            append = run({
              document: live.document,
              ...(this.state.games && { visitorListeners: this.state.visitors }),
              brought,
              ...(type === "visitor.bring" && {
                bringing: {
                  item: "12345678-1234-1234-1234-123456789abc",
                  kind: "photo",
                  wordsSha256: "a".repeat(64),
                },
              }),
              live,
              schedules: [],
              coveredHeadSequence: this.head,
              revision,
              packContentHash: behavior.contentHash,
              holdings: {
                possessions: view?.possessions ?? visitorsOf(this.state).held(),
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
    if (append.outcome === "committed")
      // As the journal keeps it: nothing of the act's own objects survives the write.
      for (const event of append.events)
        this.journal.push({
          ...structuredClone(event),
          attribution,
          partitionSequence: this.head + 1n,
        } as unknown as Recorded);
    return append;
  }

  readonly events = {
    readPartition: async (
      _: unknown,
      { from = 1n, to = this.head }: { from?: bigint; to?: bigint },
    ) => this.journal.slice(Number(from) - 1, Number(to)),
  };

  replay(to = this.head, from = { state: this.born, coveredPartitionSequence: 0n }) {
    return replayPartition(partition as never, from, to, { events: this.events } as never);
  }
}

/**
 * The replay this state replaced, one visitor and one thing at a time over the whole record. It knows
 * nothing of the reducer: it reads only the events.
 */
function perVisitorReplay(journal: readonly Recorded[], through: bigint) {
  const seen = journal.filter(({ partitionSequence }) => partitionSequence <= through);
  const by = (one: VisitorIdentity) =>
    seen.filter(
      ({ attribution: of }) =>
        of.principalId === one.principalId &&
        of.worldMembershipId === one.worldMembershipId &&
        of.personaId === one.personaId,
    );
  const visits = (one: VisitorIdentity) =>
    by(one).flatMap(({ type, payload }) => (type === "VisitorTransition" ? [payload] : []));
  const once = (entries: readonly object[]) =>
    [...new Map(entries.map((entry) => [JSON.stringify(entry), entry])).values()] as object[];
  const last = new Map<unknown, unknown>();
  const flames = new Map<unknown, unknown>();
  for (const { type, payload } of seen) {
    if (type === "visitor.sense" && payload.kind === "light-changed")
      flames.set(payload.objectId, payload.burning);
    if (type !== "visitor.mobility" || payload.kind === "crossSpace") continue;
    const { kind, objectId, recipient } = payload.action as Record<string, unknown>;
    const taken = kind === "pickup" || kind === "removeFromContainer";
    const holder = taken ? { kind: "persona", personaId: payload.personaId } : null;
    last.set(objectId, kind === "give" ? recipient : holder);
  }
  const sorted = (ids: Iterable<unknown>) => [...ids].map(String).sort();
  return {
    held: sorted(last.keys()).flatMap((objectId) =>
      last.get(objectId) ? [{ objectId, holder: last.get(objectId) }] : [],
    ),
    burning: sorted([...flames].flatMap(([id, burning]) => (burning ? [id] : []))),
    visitors: crowd.map((one) => ({
      // Who left is nowhere, and still knows what they found and the ways they went.
      spaceId: visits(one)
        .slice(-1)
        .map(({ kind, spaceId }) => (kind === "left" ? null : spaceId))
        .concat(null)[0],
      discoveries: once(
        by(one).flatMap(({ type, payload }) =>
          type === "visitor.sense" && payload.kind === "discovered" ? [payload] : [],
        ),
      ),
      crossings: once(
        visits(one).flatMap(({ kind, fromSpaceId, spaceId, exit }) =>
          kind === "moved" ? [{ kind, personaId: one.personaId, fromSpaceId, spaceId, exit }] : [],
        ),
      ),
    })),
  };
}

/** The same facts, as a state holds them. */
function heldByState(state: WorldState) {
  const visitors = visitorsOf(state);
  return {
    held: visitors.held(),
    burning: visitors.burning(),
    visitors: crowd.map((one) => {
      const { discoveries, crossings } = sensesOf(visitors, one);
      return { spaceId: standingIn(visitors.body(one)), discoveries, crossings };
    }),
  };
}

/** One random act of one random visitor, most of them possible where they stand. */
function randomAct(pick: <T>(from: readonly T[]) => T, state: WorldState) {
  const by = pick(crowd);
  const view = visitorView(state, by, []);
  const room = policy.spaces.find(({ id }) => id === view.body?.spaceId);
  if (room === undefined) return ["visitor.join", {}, by] as const;
  const inHand = view.possessions.flatMap(({ objectId, holder }) =>
    holder.kind === "persona" && holder.personaId === by.personaId ? [objectId as string] : [],
  );
  const target = pick(CARRIED);
  const mine = inHand.length > 0 ? pick(inHand) : target;
  const hand = (action: object) => ["visitor.mobility", { action }, by] as const;
  const sense = (action: object) => ["visitor.sense", { action }, by] as const;
  return pick([
    () => ["visitor.move", { exit: pick(room.exits).name }, by] as const,
    () => hand({ kind: "pickup", objectId: target }),
    () => hand({ kind: "pickup", objectId: pick(CARRIED) }),
    () => hand({ kind: "drop", objectId: mine }),
    () =>
      hand({
        kind: "give",
        objectId: mine,
        recipient: { kind: "persona", personaId: pick(crowd).personaId },
      }),
    () => hand({ kind: "placeInContainer", objectId: mine, containerId: "bag" }),
    () => hand({ kind: "removeFromContainer", objectId: target, containerId: "bag" }),
    () => sense({ kind: "light", target: pick(["lamp", "candle"]) }),
    () => sense({ kind: "extinguish", target: pick(["lamp", "candle"]) }),
    () => sense({ kind: "touch" }),
    () => sense({ kind: "listen" }),
    () => ["visitor.leave", {}, by] as const,
    () => ["visitor.use", { toolId: "hammer", targetId: "stone", use: "strike" }, by] as const,
    () => ["world.weather.set", { schemaVersion: 2, rainIntensity: pick([0, 1000]) }] as const,
  ])();
}

/** A seeded generator, so a failure names the run that shows it. */
function picker(seed: number) {
  let word = seed;
  return <T>(from: readonly T[]): T => {
    word = (Math.imul(word, 1_103_515_245) + 12_345) >>> 0;
    return from[(word >>> 8) % from.length]!;
  };
}

it("keeps what the per-visitor replay gave, live, replayed, loaded and branched", async () => {
  const pick = picker(2170);
  const place = new Place("live", birth);
  const kinds = new Set<unknown>();
  let snapshot: { ref: SnapshotRef; ports: PartitionSnapshotPorts } | undefined;
  for (let round = 1; round <= 16; round += 1) {
    for (let turn = 0; turn < 125; turn += 1) {
      const [type, payload, by] = randomAct(pick, place.state);
      await place.act(type, payload, by);
      const gift = place.state.gifts?.[0];
      if (gift)
        await place.act(
          "visitor.mobility",
          { action: { kind: "accept-gift", giftId: gift.id } },
          gift.to,
        );
    }
    const old = perVisitorReplay(place.journal, place.head);
    expect(heldByState(place.state)).toEqual(old);
    const stateHash = worldStateHash(place.state);

    // From birth, and from a snapshot taken a round ago, the same rows under the same fingerprint.
    const replayed = await place.replay();
    expect(replayed.stateHash).toBe(stateHash);
    expect(heldByState(replayed.state)).toEqual(old);
    if (snapshot) {
      const { ref, ports } = snapshot;
      const { document } = await loadPartitionSnapshot(
        {} as never,
        ref,
        behavior.contentHash,
        ports,
      );
      const resumed = await place.replay(place.head, {
        state: document.state,
        coveredPartitionSequence: ref.coveredPartitionSequence,
      });
      expect(resumed.stateHash).toBe(stateHash);
      expect(heldByState(resumed.state)).toEqual(old);
    }
    let bytes: Uint8Array = new Uint8Array();
    const ports = {
      snapshots: {
        record: async (_: unknown, ref: SnapshotRef) => ref,
        readCognition: async () => undefined,
      },
      artifacts: {
        put: async (_: unknown, input: { bytes: Uint8Array }) => {
          bytes = input.bytes;
          return input;
        },
        get: async () => ({ bytes }),
      },
    } as unknown as PartitionSnapshotPorts;
    const { live, head } = place;
    const { tenantId, worldId, timelineId, partitionId, spaceId, streamId } = partition;
    const ref = await createPartitionSnapshot({} as never, partition as never, ports, {
      scope: { tenantId, worldId, timelineId, partitionId, spaceId },
      streamId,
      coveredPartitionSequence: head,
      coveredStreamSequence: head,
      stored: encodePartitionState(live.document),
      packContentHash: behavior.contentHash,
      continuationOpen: false,
    } as never);
    snapshot = { ref, ports };

    // A timeline cut anywhere starts with the visitors of that moment, and then goes its own way.
    const cut = BigInt(pick(place.journal.map((_, index) => index + 1)));
    const { state: atCut } = await place.replay(cut);
    const atThatPoint = perVisitorReplay(place.journal, cut);
    expect(heldByState(atCut)).toEqual(atThatPoint);
    const branch = new Place(
      `branch-${round}`,
      readdressBranchState(atCut, partition as never, `branch:${round}` as TimelineId),
    );
    expect(heldByState(branch.state)).toEqual(atThatPoint);
    for (let turn = 0; turn < 20; turn += 1) {
      const [type, payload, by] = randomAct(pick, branch.state);
      await branch.act(type, payload, by);
    }
    const suffix = branch.journal.map((event) => ({
      ...event,
      partitionSequence: event.partitionSequence + cut,
    }));
    expect(heldByState(branch.state)).toEqual(
      perVisitorReplay([...place.journal.slice(0, Number(cut)), ...suffix], cut + branch.head),
    );
    expect(worldStateHash(place.state)).toBe(stateHash);
  }
  for (const { type, payload } of place.journal) kinds.add(payload.kind ?? type);
  // The run reached every way a guest changes the world, so the comparison compared something.
  expect([...kinds]).toEqual(
    expect.arrayContaining([
      "joined",
      "moved",
      "left",
      "pickup",
      "drop",
      "give",
      "placeInContainer",
      "removeFromContainer",
      "crossSpace",
      "discovered",
      "light-changed",
      "visitor.use",
    ]),
  );
  const worn = place.state.entities.find(({ objectId }) => objectId === "stone")!;
  expect(worn.useCondition).toBeDefined();
}, 60_000);

it("gives another visitor, a character's act and a rule the one value a visitor left", async () => {
  const place = new Place("one", birth);
  await place.act("visitor.join", {}, ada);
  await place.act("visitor.join", {}, bob);
  const unlit = place.state;
  await place.act("visitor.sense", { action: { kind: "light", target: "lamp" } }, ada);
  await place.act("visitor.mobility", { action: { kind: "pickup", objectId: "lamp" } }, ada);
  const lamp = place.state.entities.find(({ objectId }) => objectId === "lamp")!;
  expect(lamp).toMatchObject({
    burning: true,
    heldBy: { kind: "persona", personaId: ada.personaId },
  });

  const watching = (quantity: string, direction: string) => ({
    schemaVersion: 1,
    id: "test.watching",
    version: 1,
    trigger: {
      kind: "threshold",
      objectId: null,
      quantity,
      direction,
      value: direction === "rising" ? 1n : 0n,
    },
    bindings: [],
    condition: null,
    intents: [
      {
        commandType: "world.notify",
        commandVersion: 1,
        payload: { who: { op: "variable", name: "subject" } },
      },
    ],
    budget: { maxFanout: 4, maxDepth: 4, cooldownMs: 0n },
  });
  const at = unlit.simulationTime;
  const fired = (rule: object, before: WorldState, after: WorldState) =>
    evaluateRules({
      rules: [rule],
      catalog: [{ type: "world.notify", version: 1 }],
      transition: { from: at, to: at, before, after, events: [] },
      cooldowns: [],
      depth: 0,
    });
  const ofLamp = { ok: true, result: { intents: [{ payload: { who: "lamp" } }] } };

  // Whose hand it is in: another visitor, a character and a rule each act on that one fact.
  const grab = { action: { kind: "pickup", objectId: "lamp" } };
  const putAway = () => place.act("containment.put", { objectId: "lamp", containerId: "bag" });
  const held = place.state;
  expect(visitorView(held, bob, []).possessions).toEqual([
    { objectId: "lamp", holder: lamp.heldBy },
  ]);
  expect((await place.act("visitor.mobility", grab, bob)).outcome).toBe("rejected");
  expect((await putAway()).stableResult).toMatchObject({
    refusal: { check: "containment.possession" },
  });
  expect(fired(watching("thing.held", "rising"), unlit, held)).toMatchObject(ofLamp);
  // Put down, it is free to all three.
  await place.act("visitor.mobility", { action: { kind: "drop", objectId: "lamp" } }, ada);
  const freed = place.state;
  expect(visitorView(freed, bob, []).possessions).toEqual([]);
  expect(fired(watching("thing.held", "falling"), held, freed)).toMatchObject(ofLamp);
  expect((await putAway()).outcome).toBe("committed");
  const unpack = { kind: "removeFromContainer", objectId: "lamp", containerId: "bag" };
  expect((await place.act("visitor.mobility", { action: unpack }, bob)).outcome).toBe("committed");

  // That it burns: the same row again, still so once it changed hands.
  expect(visitorView(held, bob, []).senses.burning).toEqual(["lamp"]);
  expect(fired(watching("thing.burning", "rising"), unlit, held)).toMatchObject(ofLamp);
  expect(visitorView(place.state, ada, []).senses.burning).toEqual(["lamp"]);
});

it("keeps a held thing held though its ID looks like one a player brought", () => {
  const objectId = `brought.${"0123456789abcdef".repeat(2)}` as ObjectId;
  const holder = { kind: "persona", personaId: ada.personaId } as const;
  const named = (archetypeId: string) =>
    createWorldState({
      ...birth,
      entities: birth.entities.map((entity) =>
        entity.objectId === "stone" ? { ...entity, objectId, archetypeId, heldBy: holder } : entity,
      ),
    });
  const seen = (state: WorldState, brought: { objectId: string }[]) =>
    visitorView(state, bob, brought, LiveWorld.from(state).visitors).possessions;
  expect(seen(named("reference.weather@1"), [])).toEqual([{ objectId, holder }]);
  // One a player did bring is gone once it was withdrawn.
  const photo = named(BROUGHT_ARCHETYPES.photo);
  expect(seen(photo, [])).toEqual([]);
  expect(seen(photo, [{ objectId }])).toEqual([{ objectId, holder }]);
});

it("keeps the dead a visitor elsewhere still knows of among the world's things", async () => {
  const place = new Place("known", birth);
  await place.act("visitor.join", {}, ada);
  const state = recordDiscovery(place.state, ada, "stone" as ObjectId);
  // The place of an act of time's own holds no visitor, so it asks the world what they name.
  const { elsewhere } = LiveWorld.from(state).place({ timed: true });
  expect(elsewhere?.names("stone")).toBe(true);
  expect(elsewhere?.names("nobody-knows")).toBe(false);
});

it("checks same-room recall bindings and remembers the floor before a direct put", async () => {
  const restricted = visitor("restricted");
  const place = new Place("recall", birth, {
    ...policy,
    carrying: true,
    mobility: {
      ...policy.mobility,
      bindings: [
        ...policy.mobility.bindings,
        {
          policyId: "stay",
          policyVersion: "1",
          scopeType: "persona",
          scopeId: restricted.personaId,
          rules: { moveWithinSpace: "deny" },
        },
      ],
    },
  });
  for (const player of [ada, bob, restricted]) await place.act("visitor.join", {}, player);
  const move = (by: VisitorIdentity, kind: string, more = {}) =>
    place.act("visitor.mobility", { action: { kind, objectId: "hammer", ...more } }, by);
  for (const kind of ["placeInContainer", "removeFromContainer"])
    expect((await move(ada, kind, { containerId: "bag" })).outcome).toBe("committed");
  expect(
    (await move(ada, "give", { recipient: { kind: "persona", personaId: bob.personaId } })).outcome,
  ).toBe("committed");
  expect(
    (
      await place.act(
        "visitor.mobility",
        { action: { kind: "accept-gift", giftId: place.state.gifts![0]!.id } },
        bob,
      )
    ).outcome,
  ).toBe("committed");
  expect((await move(ada, "recall")).stableResult).toMatchObject({
    refusal: { code: "unavailable" },
  });
  for (const { personaId: to } of [ada, restricted]) {
    expect(
      (
        await place.act(
          "visitor.commons",
          { action: { kind: "own-allow", objectId: "hammer", to } },
          bob,
        )
      ).outcome,
    ).toBe("committed");
  }
  expect((await move(restricted, "recall")).stableResult).toMatchObject({
    refusal: { code: "unavailable" },
  });
  expect((await move(ada, "recall")).outcome).toBe("committed");
  for (const state of [place.state, (await place.replay()).state]) {
    const hammer = state.entities.find((t) => t.objectId === "hammer")!;
    expect(hammer.heldBy).toBeUndefined();
    expect(hammer.containment).toEqual({ kind: "object", capacity: 4 });
  }
});

it("calls a brought photograph and a bag's contents back independently", async () => {
  const place = new Place("bag", birth, {
    ...policy,
    carrying: true,
    bringing: { level: "words", photograph: { becomes: "a print" } },
    games: parseVisitorPolicy({
      type: "clockgrove.visitor-policy",
      schemaVersion: 1,
      entrySpaceId: den.spaceId,
      spaces: policy.spaces,
      entities: [],
      games: [
        {
          id: "race",
          name: "Race",
          about: "Reach the cellar.",
          players: { min: 2, max: 2 },
          start: { on: "players" },
          endings: [
            {
              id: "end",
              name: "Done",
              how: "Walk.",
              says: "Done.",
              result: "win",
              when: { is: "player-in", space: "cellar" },
            },
          ],
        },
      ],
    }).games,
  });
  for (const who of [ada, bob]) await place.act("visitor.join", {}, who);
  const move = async (by: VisitorIdentity, action: object) => {
    const result = await place.act("visitor.mobility", { action }, by);
    expect(result.stableResult).not.toHaveProperty("refusal");
  };
  expect(
    (await place.act("visitor.commons", { action: { kind: "game-start", game: "race" } }, ada))
      .outcome,
  ).toBe("committed");
  expect(
    (
      await place.act(
        "visitor.commons",
        { action: { kind: "game-invite", gameId: "game-1", personaId: bob.personaId } },
        ada,
      )
    ).outcome,
  ).toBe("committed");
  expect(
    (await place.act("visitor.commons", { action: { kind: "game-join", gameId: "game-1" } }, bob))
      .outcome,
  ).toBe("committed");
  expect(
    (await place.act("visitor.bring", { item: "12345678-1234-1234-1234-123456789abc" }, ada))
      .outcome,
  ).toBe("committed");
  await move(bob, { kind: "recall", objectId: "Print" });
  await move(ada, { kind: "placeInContainer", objectId: "hammer", containerId: "bag" });
  await move(ada, { kind: "pickup", objectId: "bag" });
  await move(ada, { kind: "placeInContainer", objectId: "stone", containerId: "bag" });
  expect((await place.act("visitor.move", { exit: "north" }, ada)).outcome).toBe("committed");
  await move(bob, { kind: "recall", objectId: "hammer" });
  await move(bob, { kind: "recall", objectId: "stone" });
  for (const state of [place.state, (await place.replay()).state]) {
    expect(state.entities.find((t) => t.objectId === "stone")?.spaceId).toBe(den.spaceId);
    expect(state.entities.find((t) => t.objectId === "hammer")).toMatchObject({
      spaceId: den.spaceId,
      containment: { capacity: 4 },
    });
    expect(state.entities.find((t) => t.objectId === "bag")).toMatchObject({
      spaceId: "yard",
      heldBy: { personaId: ada.personaId },
    });
    expect(
      state.entities.find((t) => t.archetypeId === BROUGHT_ARCHETYPES.photo)?.heldBy,
    ).toBeUndefined();
  }
});

it("shows a find in an open bag and by hand, then lets its recipient use it", async () => {
  const map = {
    ...policy,
    carrying: true,
    entities: policy.entities.map((e) => (e.id === "hammer" ? { ...e, discoverBy: "touch" } : e)),
  } as unknown as VisitorMap;
  const place = new Place("find", birth, map);
  for (const who of [ada, bob]) await place.act("visitor.join", {}, who);
  const move = async (by: VisitorIdentity, action: object) => {
    const result = await place.act("visitor.mobility", { action }, by);
    expect(result.stableResult).not.toHaveProperty("refusal");
  };
  const see = (visible: boolean, as = map) => {
    const view = visitorView(place.state, bob, []);
    for (const observer of ["public" as const, { ...bob, senses: view.senses }]) {
      const look = lookAsVisitor(as, den.spaceId, place.state, view.possessions, observer);
      const holders = new Map(view.possessions.map((p) => [p.objectId, p.holder]));
      expect(
        lookAsVisitorOnLiveWorld(as, den.spaceId, LiveWorld.from(place.state), holders, observer),
      ).toEqual(look);
      expect(look.ok && look.entities.some((e) => e.name === "hammer")).toBe(visible);
    }
  };
  see(false);
  await place.act("visitor.sense", { action: { kind: "touch" } }, ada);
  await move(ada, { kind: "pickup", objectId: "hammer" });
  see(true);
  await move(ada, { kind: "placeInContainer", objectId: "hammer", containerId: "bag" });
  await move(ada, { kind: "pickup", objectId: "bag" });
  see(true);
  see(false, {
    ...map,
    mobility: {
      ...map.mobility!,
      archetypes: [{ id: "reference.weather", mobility: "world", container: { open: false } }],
    },
  });
  expect(visitorView(place.state, bob, []).body?.discoveries).toEqual([]);
  await move(ada, { kind: "removeFromContainer", objectId: "hammer", containerId: "bag" });
  await move(ada, {
    kind: "give",
    objectId: "hammer",
    recipient: { kind: "persona", personaId: bob.personaId },
  });
  await move(bob, { kind: "accept-gift", giftId: place.state.gifts![0]!.id });
  expect(
    (await place.act("visitor.use", { toolId: "hammer", targetId: "stone", use: "strike" }, bob))
      .outcome,
  ).toBe("committed");
  expect(visitorView((await place.replay()).state, bob, []).body?.discoveries).toContain("hammer");
});
