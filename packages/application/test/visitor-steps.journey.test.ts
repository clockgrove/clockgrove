// test-tier: 0
// test-seconds: 3
// test-claim: every kind of a visitor's act (join, move, take, put, use, sense, speech, plot and trade), and one that stops a resident's walk, takes the same counted steps in a village of 128 things and of 12,800, puts no whole state together, and gives what the same act gives on the decoded partition
import { join } from "node:path";
import { createWorldState, type WorldEntity, type WorldState } from "@clockgrove/domain";
import { broughtObjectId, executeWorldKernel, serializeNamedRandomState } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { scenarioInput, scenarios } from "../../kernel/test/weather-needs.scenario.js";
import {
  behaviorPackOf,
  createSimulatorPackPorts,
  seedGenesis,
} from "../../simulator/src/index.js";
import { loadPack, REPO_ROOT } from "../../simulator/test/conformance/pack-source.js";
import { sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import {
  buildWorldPack,
  decodeResource,
  validateWorldPack,
} from "../../world-pack-sdk/src/index.js";
import {
  decodePartitionState,
  encodePartitionState,
  executeWorldCommand,
  LivePartition,
  stateRowChanges,
  type WorldCommandAppend,
  type WorldCommandStep,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const base = await scenarioInput(scenarios.weather);
const { source } = await loadPack(join(REPO_ROOT, "worlds/wickerfold"));
const ports = { sha256: sha256Hex };
const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
if (!built.ok) throw new Error(built.error.code);
const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
if (!seeded.ok) throw new Error(seeded.error.code);
const born: WorldState = seeded.value.bundle.state;
const validated = await validateWorldPack(source, createSimulatorPackPorts(ports));
if (!validated.ok) throw new Error(validated.error.code);
const pack = behaviorPackOf(validated.value, seeded.value.bundle.artifact)!;
const behavior = { ...pack, archetypes: [...pack.archetypes, "loose.thing@1"] };

const GREEN = "wick.village";
const LANE = "wick.lane";
const [A, B] = ["ada", "ben"];
const can = born.entities.find(({ objectId }) => objectId === "wick.can-green-1")!;
const { resource: _resource, ...bare } = can;
const physics = { movable: true, mass: 1, material: "tin", shape: "box", breakable: false };
const thing = (objectId: string, spaceId: string, more: object = {}) =>
  ({ ...bare, objectId, archetypeId: "loose.thing@1", spaceId, physics, ...more }) as WorldEntity;
const uses = { targetUses: ["strike"], visitorUses: ["strike"], toolUses: ["strike"] };
const HAND = ["ball", "bag", "lamp"];

/** The two who act, as the world holds them. */
const VISITORS = [A, B].map((personaId) => ({
  principalId: FIXTURE_SCOPE.principalId,
  worldMembershipId: `${personaId}-member`,
  personaId,
  spaceId: GREEN,
  placedBy: "joined",
  turn: 1,
  discoveries: [],
  crossings: [],
}));

/** The village with something to carry, two grown beds and, in lanes nobody visits, the rest. */
function village(size: number, away?: RegExp, more: object = {}): WorldState {
  const near = born.entities.map((given) => {
    const { locationId: _shelter, ...loose } = given;
    const entity = away?.test(given.objectId) ? { ...loose, spaceId: "far-0" } : given;
    return /^wick\.crop-green-[12]$/u.test(entity.objectId)
      ? { ...entity, resource: { kind: "food", quantity: 6 } }
      : entity;
  });
  const hand = HAND.map((id) =>
    thing(id, GREEN, id === "bag" ? { containment: { kind: "object", capacity: 4 } } : {}),
  );
  const far = Array.from({ length: size - near.length - hand.length }, (_, index) =>
    // Some have for an id a word that visitors' acts use of something else.
    thing(["water", "food"][index] ?? `zz-${String(index).padStart(5, "0")}`, `far-${index % 40}`),
  );
  return createWorldState({
    ...born,
    visitors: VISITORS,
    ...more,
    entities: [...near, ...hand, ...far],
  } as never);
}

const path = "policies/visitors.json";
const map = decodeResource(source.resources[path]!, path) as unknown as {
  entities: object[];
  spaces: object[];
};
const policy = {
  ...map,
  entities: [
    ...map.entities,
    ...HAND.map((id) => ({
      id,
      name: id,
      ...uses,
      ...(id === "lamp" && { light: { lit: "Lit." } }),
    })),
  ],
  spaces: [
    { ...map.spaces[0], exits: [{ name: "north", to: LANE }] },
    { id: LANE, name: "Lane", description: "A lane.", exits: [{ name: "south", to: GREEN }] },
  ],
  commons: {
    builderRoles: ["builder"],
    residentRoles: ["builder"],
    claimable: [],
    lots: ["lot-1", "lot-2"],
    materials: [],
    recipes: [],
    settings: [],
    quorum: 1,
    claims: { standing: "clears" },
  },
  mobility: {
    archetypes: [{ id: "loose.thing", mobility: "world", container: { open: true } }],
    acceptsGifts: [],
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "world",
        rules: Object.fromEntries(
          ["pickup", "drop", "moveWithinSpace", "placeInContainer", "removeFromContainer"].map(
            (rule) => [rule, "allow"],
          ),
        ),
      },
    ],
  },
};

type Act = readonly [name: string, type: string, payload: object, who?: string, held?: boolean];
const act = (type: string, action: object, who = A, held = false): Act => [
  (action as { kind: string }).kind,
  type,
  { action },
  who,
  held,
];
const hand = (kind: string, more: object = {}, held = false) =>
  act("visitor.mobility", { kind, objectId: "ball", ...more }, A, held);
const commons = (kind: string, more: object, who = A) =>
  act("visitor.commons", { kind, ...more }, who);
const plot = (kind: string, more: object = {}, who = A) =>
  commons(kind, { plotId: `wick.plot-green-${who === A ? 1 : 2}`, ...more }, who);
const offer = (giveQuantity: number) =>
  commons("trade-offer", { to: B, give: "food", giveQuantity, want: "water", wantQuantity: 1 });
const answer = (kind: string, who = A) => commons(kind, { tradeId: "newest" }, who);
const ACTS: readonly Act[] = [
  ["join", "visitor.join", {}, "newcomer"],
  ["move", "visitor.move", { exit: "north" }],
  ["say", "visitor.say", { text: "Good day." }],
  ["say", "visitor.say", { text: "Good day, Bettany.", actorId: "wick.bettany" }],
  ["emote", "visitor.emote", { text: "waves" }],
  [
    "whisper",
    "visitor.whisper",
    { text: "Psst.", recipient: { kind: "character", characterId: "wick.bettany" } },
  ],
  act("visitor.sense", { kind: "listen" }),
  act("visitor.sense", { kind: "touch" }),
  hand("pickup"),
  hand("drop", {}, true),
  hand("placeInContainer", { containerId: "bag" }, true),
  hand("removeFromContainer", { containerId: "bag" }),
  ["use", "visitor.use", { toolId: "bag", targetId: "ball", use: "strike" }],
  plot("plot-claim", {}, B),
  plot("plot-allow", { personaId: B, uses: ["water"] }),
  plot("plot-water", { quantity: 4 }),
  plot("plot-fill", { sourceObjectId: "wick.well" }),
  plot("plot-harvest", { quantity: 4 }),
  plot("plot-harvest", { quantity: 4 }, B),
  offer(1),
  answer("trade-withdraw"),
  offer(2),
  answer("trade-decline", B),
  offer(2),
  answer("trade-accept", B),
  // A grower is asked to help, is made an offer, and has the one it made accepted.
  plot("plot-allow", { personaId: "wick.tamsin", uses: ["harvest"] }),
  commons("trade-offer", {
    to: "wick.corwin",
    give: "food",
    giveQuantity: 1,
    want: "water",
    wantQuantity: 1,
  }),
  answer("trade-withdraw"),
  answer("trade-accept"),
  offer(1),
  plot("plot-release"),
];
/** What Corwin has offered ada, who holds a bed since before she came. */
const GROWERS = {
  tradeId: "a-growers-offer",
  actorId: "wick.corwin",
  give: { objectId: "wick.can-corwin", kind: "water", quantity: 1 },
  receiveObjectId: "wick.basket-corwin",
  toPersonaId: A,
  want: { objectId: "wick.basket-green-1", kind: "food", quantity: 1 },
  deadline: born.simulationTime + 86_400_000n,
};

/** One act stepped as the owner's journal steps it, on the partition kept `live` or decoded. */
async function step(
  id: string,
  [name, type, body, personaId = A, held]: Act,
  document: LivePartition["document"],
  live?: LivePartition,
  pack = behavior,
): Promise<WorldCommandAppend> {
  const state = live?.head ?? document.state;
  const { revision } = state;
  const scope = {
    ...FIXTURE_SCOPE,
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    partitionId: state.partitionId,
    spaceId: GREEN,
  };
  const request = fixtureRequest(scope, id, []);
  const person = { callerKind: "person", authentication: { method: "issuer-token" } };
  const visitor = { personaId, worldMembershipId: `${personaId}-member` };
  const { action } = body as { action?: { tradeId?: string } };
  const payload = action?.tradeId
    ? { action: { ...action, tradeId: state.trades!.at(-1)!.tradeId } }
    : body;
  const holder = { kind: "persona", personaId };
  const installed =
    type === "visitor.bring"
      ? {
          ...policy,
          bringing: {
            level: "words",
            photograph: { becomes: "a print", needsLight: true, perVisitor: 3, worldTotal: 40 },
          },
        }
      : policy;
  let append!: WorldCommandAppend;
  await executeWorldCommand(
    {
      ...request,
      authorization: { ...request.authorization, ...person },
      authorityDecision: {
        ...request.authorityDecision,
        inputs: {
          ...request.authorityDecision.inputs,
          ...person,
          ...visitor,
          roles: ["builder"],
          grants: ["runtime:world-command"],
        },
      },
      command: {
        ...request.command,
        schemaVersion: 1,
        type,
        payload: { schemaVersion: 1, ...payload },
        expected: { partitionRevision: revision },
        attribution: {
          ...request.command.attribution,
          principalId: scope.principalId,
          effectiveActorId: personaId,
          ...visitor,
        },
      },
    } as never,
    {
      behavior: { behaviorFor: async () => pack, visitorPolicyFor: async () => installed },
      visitors: {
        contentHash: pack.contentHash,
        spaceDefinitions: [
          { id: GREEN, frame: type === "visitor.bring" ? state.spatialFrames[0] : bare.pose },
        ],
        policy: installed,
      },
      journal: {
        executeWorldCommand: async (_: unknown, run: WorldCommandStep) => {
          append = run({
            document,
            ...(type === "visitor.bring" && {
              bringing: {
                item: (payload as { item: string }).item,
                kind: "photo",
                wordsSha256: "a".repeat(64),
              },
            }),
            ...(live && { live }),
            schedules: [],
            coveredHeadSequence: 0n,
            revision,
            packContentHash: pack.contentHash,
            visitorAnchor: name === "join" ? null : GREEN,
            holdings: {
              possessions: held ? [{ objectId: "ball", holder }] : [],
              presentPersonas: [],
            },
          } as never);
          return { value: append.stableResult, events: [], projectionDelta: null };
        },
      },
    } as never,
  );
  return append;
}

type Steps = NonNullable<ReturnType<LivePartition["steps"]>>;
const difference = (after: Steps, before: Steps) =>
  Object.entries(after).map(([key, count]) => [key, count - before[key as keyof Steps]]);

it("steps each visitor's act alike in a village of 128 things and of 12,800", async () => {
  const beds = born.plots!.map((entry) =>
    entry.plotId === "wick.plot-green-1" ? { ...entry, holderPersonaId: A } : entry,
  );
  const counted: unknown[] = [];
  for (const size of [128, 12_800]) {
    let document: LivePartition["document"] = {
      state: village(size, undefined, { trades: [GROWERS], plots: beds }),
      schedules: seeded.value.bundle.schedules as typeof base.schedules,
      randomState: serializeNamedRandomState(base.randomState),
    };
    const live = new LivePartition(document);
    // The first act opens the world, which reads it whole.
    await step("open", ACTS[2]!, document, live);
    live.settle(true);
    const steps: unknown[] = [];
    for (const [index, each] of ACTS.entries()) {
      const before = live.steps()!;
      const onLive = await step(`act-${index}`, each, live.document, live);
      const { state, rowChanges, ...rest } = onLive;
      live.settle(rest.outcome === "committed");
      expect([each[0], rest.outcome]).toEqual([each[0], "committed"]);
      const taken = difference(live.steps()!, before);
      expect(taken).toContainEqual(["materialized", 0]);
      steps.push([each[0], taken, rowChanges, rest.events]);
      // What each act gives is compared with the decoded partition's where that is cheap to make.
      if (size > 128) continue;
      const { state: decoded, ...plain } = await step(`act-${index}`, each, document);
      expect(rest).toEqual(plain);
      expect(state!.stateHash).toBe(decoded!.stateHash);
      expect(rowChanges).toEqual(
        stateRowChanges(encodePartitionState(document).rows, decoded!.rows),
      );
      document = decodePartitionState(decoded!);
    }
    counted.push(steps);
    // The bed given up is no one's, and neither its helpers nor the offer of its food are left.
    const { plots, trades } = live.head!;
    expect(plots!.find(({ plotId }) => plotId === "wick.plot-green-1")).toMatchObject({
      grants: [],
    });
    expect(JSON.stringify([plots, trades])).not.toContain(`"${A}"`);
  }
  expect(counted[1]).toEqual(counted[0]);
});

it("steps alike an act that only names someone whose plot is in another room", async () => {
  const plots = born.plots!.map((entry) => {
    const holder = { "wick.plot-green-1": A, "wick.plot-green-2": B }[entry.plotId as string];
    return holder === undefined ? entry : { ...entry, holderPersonaId: holder };
  });
  const counted: unknown[] = [];
  for (const size of [128, 12_800]) {
    const live = new LivePartition({
      state: village(size, /-green-2$/u, { plots }),
      schedules: seeded.value.bundle.schedules as typeof base.schedules,
      randomState: serializeNamedRandomState(base.randomState),
    });
    await step("open", ACTS[2]!, live.document, live);
    live.settle(true);
    const before = live.steps()!;
    const act = plot("plot-allow", { personaId: B, uses: ["water"] });
    const { outcome, events } = await step("allow", act, live.document, live);
    expect(outcome).toBe("committed");
    counted.push([events, difference(live.steps()!, before)]);
  }
  expect(counted[1]).toEqual(counted[0]);
});

it("reads a room its owner gives up from elsewhere, which clears only when nothing lies in it", async () => {
  const built = (spaceId: string) => ({
    spaceId,
    fromSpaceId: GREEN,
    exit: spaceId,
    returnExit: "back",
    name: spaceId,
    description: "Four walls.",
    entry: "open",
    admitted: [],
  });
  const rooms = [built("lot-1"), built("lot-2")];
  const owners = rooms.map(({ spaceId }) => ({ spaceId, personaIds: [A] }));
  const none = { consumed: [], objects: [], settings: [], proposals: [], made: 0, proposed: 0 };
  const counted: unknown[] = [];
  for (const size of [128, 12_800]) {
    const state = village(size, undefined, { commons: { ...none, rooms, owners } });
    const entities = state.entities.map((entity) =>
      entity.objectId === "ball" ? { ...entity, spaceId: "lot-2" } : entity,
    ) as never;
    const live = new LivePartition({
      state: createWorldState({ ...state, entities }),
      schedules: seeded.value.bundle.schedules as typeof base.schedules,
      randomState: serializeNamedRandomState(base.randomState),
    });
    await step("open", ACTS[2]!, live.document, live);
    live.settle(true);
    const steps: unknown[] = [];
    for (const spaceId of ["lot-1", "lot-2"]) {
      const before = live.steps()!;
      const { outcome, events } = await step(
        `leave-${spaceId}`,
        commons("release", { spaceId }),
        live.document,
        live,
      );
      expect(outcome).toBe("committed");
      live.settle(true);
      steps.push([events, difference(live.steps()!, before)]);
    }
    expect(live.head!.commons!.rooms.map(({ spaceId }) => spaceId)).toEqual(["lot-2"]);
    counted.push(steps);
  }
  expect(counted[1]).toEqual(counted[0]);
});

const WALKER = "wick.bettany";
const at = { kind: "character", characterId: WALKER };
const TO_WALKER: { act: Act }[] = [
  { act: ["say", "visitor.say", { text: "Wait!", actorId: WALKER }] },
  { act: ["sing", "visitor.sound", { action: { kind: "sing", at } }] },
];
it.each(TO_WALKER)("stops a walking resident a visitor would $act.0 to", async ({ act: said }) => {
  const counted: unknown[] = [];
  for (const size of [128, 12_800]) {
    // The other green's plants grow in a room the act never reads. Bettany has
    // chosen food nine metres off.
    const near = village(size, /-green-2$/u);
    const { pose } = near.entities.find(({ objectId }) => objectId === WALKER)!;
    const [x, y] = pose.coordinates;
    const there = { ...pose, coordinates: [x! + 9_000n, y!] };
    const state = createWorldState({
      ...near,
      entities: near.entities.map((entity) =>
        entity.objectId === "ball"
          ? { ...entity, pose: there, resource: { kind: "food", quantity: 2 } }
          : entity.objectId === WALKER
            ? { ...entity, selectedAction: { kind: "seek-food", targetObjectId: "ball" } }
            : entity,
      ),
    } as never);
    if (base.input.kind !== "command") throw new Error("command required");
    const { command } = base.input;
    const started = executeWorldKernel({
      ...base,
      partition: {
        ...base.partition,
        partitionId: state.partitionId,
        revision: state.revision,
        state,
      },
      simulationTime: state.simulationTime,
      schedules: seeded.value.bundle.schedules,
      pack: {
        ...base.pack,
        packId: behavior.packId,
        packVersion: behavior.packVersion,
        pack: behavior,
      },
      policies: {
        schemaVersion: 1,
        policyVersions: { routine: behavior.policy.version },
        policy: behavior.policy,
      },
      input: {
        kind: "command",
        command: {
          ...command,
          type: "movement.start",
          target: {
            ...command.target,
            tenantId: state.tenantId,
            worldId: state.worldId,
            timelineId: state.timelineId,
            id: state.worldId,
          },
          expected: { partitionRevision: state.revision },
          payload: {
            schemaVersion: 1,
            objectId: WALKER,
            destination: { kind: "pose", pose: there },
            unitsPerSecond: 1_000n,
            observeUntil: state.simulationTime,
          },
        },
      },
    } as never);
    if (!started.ok) throw new Error(JSON.stringify(started.error));
    const walker = started.result.state.entities.find(({ objectId }) => objectId === WALKER)!;
    expect([walker.spaceId, walker.movement?.status]).toEqual([GREEN, "active"]);
    const document = {
      state: started.result.state,
      schedules: started.result.schedules as typeof base.schedules,
      randomState: serializeNamedRandomState(base.randomState),
    };
    const live = new LivePartition(document);
    await step("open", ["emote", "visitor.emote", { text: "waves" }], document, live);
    live.settle(true);
    const before = live.steps()!;
    const { outcome, events, state: kept } = await step("say", said, live.document, live);
    expect(outcome).toBe("committed");
    expect(events.map(({ type }) => type)).toEqual(
      expect.arrayContaining(["movement.interrupted", "exchange.opened"]),
    );
    const taken = difference(live.steps()!, before);
    expect(taken).toContainEqual(["materialized", 0]);
    if (size === 128)
      expect(kept!.stateHash).toBe((await step("say", said, document)).state!.stateHash);
    counted.push([events, taken]);
  }
  expect(counted[1]).toEqual(counted[0]);
});

it("brings a picture with the same live reads at 100 and 50,000 things", async () => {
  const item = "12345678-1234-1234-1234-123456789abc";
  const bring: Act = ["bring", "visitor.bring", { item }];
  const counts = [];
  for (const size of [100, 50_000]) {
    const initial = base.partition.state;
    const extras = Array.from({ length: size - initial.entities.length }, (_, i) => ({
      ...thing(`extra-${i}`, "away"),
      pose: initial.entities[0]!.pose,
    }));
    const document = {
      state: createWorldState({
        ...initial,
        place: { placeId: "village", first: true },
        visitors: VISITORS,
        entities: [...initial.entities, ...extras],
      } as never),
      schedules: base.schedules,
      randomState: serializeNamedRandomState(base.randomState),
    };
    expect(document.state.entities).toHaveLength(size);
    const live = new LivePartition(document);
    const weather = {
      ...base.pack.pack,
      archetypes: [...base.pack.pack.archetypes, "loose.thing@1"],
    };
    // Start from rows after a clock write, without a cached whole state.
    live.begin(weather).moveClock(initial.simulationTime);
    live.settle(true);
    const before = live.steps()!;
    const result = await step("picture", bring, live.document, live, weather);
    expect(result.outcome).toBe("committed");
    live.settle(true);
    const taken = difference(live.steps()!, before);
    expect(taken).toContainEqual(["materialized", 0]);
    counts.push(taken);
    expect(live.thing(broughtObjectId(item))).toMatchObject({
      spaceId: GREEN,
      archetypeId: "clockgrove.brought-photo@1",
    });
    if (size === 100) {
      const plain = await step("picture", bring, document, undefined, weather);
      expect(result.events).toEqual(plain.events);
      expect(result.state!.stateHash).toBe(plain.state!.stateHash);
    }
  }
  expect(counts[1]).toEqual(counts[0]);
});
