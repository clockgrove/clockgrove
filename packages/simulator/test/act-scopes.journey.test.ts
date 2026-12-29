// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 12
// test-claim: every command in the kernel's registry says what it reads, and in a village with weather, plants, plots and trades each one runs on that place, as the whole world runs it, in the same counted steps with 128 things as with 12,800; so does a step of time with nothing due, one with work due costs by its events, and one event reduced checks only what it changed; a word that is also some distant thing's id brings in no room, what is elsewhere still decides what the whole world would, and whoever promised to go goes with what they carry, read only by a command that passes their time and never with who else shelters where they do; what acts made is counted, and what a used-up heap held is put down, wherever it is; a resident a player talks with leaves its work until the talk ends
import { join } from "node:path";
import type { CommandId } from "@clockgrove/contracts";
import {
  checkedStateRecords,
  createWorldState,
  reduceWorldEvent,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import {
  CommandRegistry,
  createDeterministicIdSource,
  executeWorldKernel,
  LiveWorld,
  WORLD_OWNER,
  type WorldKernelInput,
  worldRegistryIdentity,
  worldStateFingerprint,
} from "@clockgrove/kernel";
import { buildWorldPack, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createScheduleQueue } from "../../kernel/src/scheduler.js";
import { dispatchWorldDecision } from "../../kernel/src/world.js";
import { listWalks } from "../../kernel/test/list-walks.js";
import { scenarioInput, scenarios } from "../../kernel/test/weather-needs.scenario.js";
import { behaviorPackOf, createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { loadPack, REPO_ROOT } from "./conformance/pack-source.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";

/** Each leaves room for the one thing an act here may make. */
const SIZES = [127, 12_799] as const;
const HOUR = 3_600_000n;
const base = await scenarioInput(scenarios.weather);
const { source } = await loadPack(join(REPO_ROOT, "worlds/wickerfold"));
const ports = createSimulatorPackPorts({ sha256: sha256Hex });
const built = await buildWorldPack(source, ports);
const validated = await validateWorldPack(source, ports);
if (!built.ok || !validated.ok) throw new Error("the village's pack is refused");
const { artifact } = built.value;
const seeded = await seedGenesis({ artifact, source }, { sha256: sha256Hex });
if (!seeded.ok) throw new Error(seeded.error.code);
/** The village without what lies by its well: each test here lays out the loose things it counts. */
const born: WorldState = {
  ...seeded.value.bundle.state,
  entities: seeded.value.bundle.state.entities.filter(
    ({ objectId }) => !/^wick\.(?:flask|satchel|whistle)$/u.test(objectId),
  ),
};
const villagePack = behaviorPackOf(validated.value, artifact)!;
const comesInAmounts = (one: string, more: object = {}) => ({
  kind: one,
  one,
  many: `${one}s`,
  mass: 1_000,
  splits: true,
  archetypeId: "loose.thing@1",
  ...more,
});
const pack = {
  ...villagePack,
  archetypes: [...villagePack.archetypes, "loose.thing@1"],
  policy: {
    ...villagePack.policy,
    amounts: {
      schemaVersion: 1 as const,
      kinds: [comesInAmounts("log", { names: ["Bramble", "Clover"] }), comesInAmounts("fence")],
      recipes: [
        {
          id: "fence",
          name: "A fence",
          uses: [{ kind: "log", quantity: 3 }],
          makes: { kind: "fence", quantity: 1 },
        },
      ],
    },
  },
};

const { resource: _resource, ...bare } = born.entities.find(
  ({ objectId }) => objectId === "wick.can-green-1",
)!;
const pose = bare.pose;
const { pose: beside, spaceId: home } = born.entities.find(
  ({ objectId }) => objectId === "wick.corwin",
)!;
const thing = (objectId: string, spaceId = "wick.village", more: object = {}) =>
  ({
    ...bare,
    objectId,
    archetypeId: "loose.thing@1",
    spaceId,
    physics: { movable: true, mass: 1, material: "tin", shape: "box", breakable: false },
    ...more,
  }) as WorldEntity;

type Things = readonly WorldEntity[];
/** What a test changes of the village: its things, and its state's own fields. */
interface Change {
  readonly things?: (near: Things) => Things;
  readonly far?: (thing: WorldEntity, index: number) => WorldEntity;
  readonly state?: object;
  readonly policy?: object;
  /** Hands the schedules over in the reverse of the order they are dispatched in. */
  readonly reversed?: boolean;
  /** How long after the world is born everyone's first decision falls due. */
  readonly idle?: bigint;
}

/** The village with food in every bed and basket, some loose things and, in lanes nobody visits, the rest. */
function village(size: number, change: Change = {}): WorldState {
  const own = [
    ...born.entities.map((entity) =>
      /^wick\.(?:crop|basket)-/u.test(entity.objectId)
        ? { ...entity, resource: { kind: "food", quantity: 6 } }
        : entity.objectId === "wick.corwin"
          ? { ...entity, selectedAction: { kind: "seek-food", targetObjectId: "crust" } }
          : entity,
    ),
    thing("ball"),
    thing("loaf", home, { pose: beside, resource: { kind: "food", quantity: 2 } }),
    thing("crust", home, { resource: { kind: "food", quantity: 1 } }),
    thing("woodpile", home, { resource: { kind: "log", quantity: 20 } }),
    thing("stack", home, { resource: { kind: "log", quantity: 4 } }),
    thing("bag", "wick.village", { containment: { kind: "object", capacity: 4 } }),
    thing("purse", "wick.village", { containment: { kind: "object", capacity: 4 } }),
    thing("coin", "wick.village", {
      containment: { kind: "object", capacity: 1, containerId: "purse" },
    }),
  ] as Things;
  const near = change.things?.(own) ?? own;
  const far = Array.from({ length: size - near.length }, (_, index) => {
    const made = thing(`zz-${String(index).padStart(5, "0")}`, `far-${index % 40}`);
    return change.far?.(made, index) ?? made;
  });
  return createWorldState({ ...born, ...change.state, entities: [...near, ...far] } as never);
}

type World = Pick<WorldKernelInput, "schedules" | "randomState"> & {
  readonly search?: WorldKernelInput["search"];
  readonly live: LiveWorld;
  readonly policy: typeof pack.policy;
};
const opened = (size: number, change?: Change): World => ({
  live: LiveWorld.from(village(size, change)),
  policy: { ...pack.policy, ...change?.policy },
  schedules: (
    (change?.reversed
      ? seeded.value.bundle.schedules.toReversed()
      : seeded.value.bundle.schedules) as World["schedules"]
  ).map((item) => ({ ...item, dueAt: (item.dueAt + (change?.idle ?? 0n)) as typeof item.dueAt })),
  randomState: base.randomState,
});

function run(
  world: World,
  id: string,
  type: string,
  version: number,
  payload: object,
  test = false,
  trial = false,
) {
  if (base.input.kind !== "command") throw new Error("command required");
  const state = world.live.current;
  const actor = (payload as { actorId?: string }).actorId ?? "wick.corwin";
  const attribution = {
    ...base.attribution,
    effectiveActorId: actor,
    principalId: "creator",
    worldMembershipId: "creator-member",
  };
  const { authorityDecisionId: _decision, ...intent } = attribution;
  const { tenantId, worldId, timelineId, partitionId, revision, simulationTime } = state;
  const commandId = id as CommandId;
  const { command } = base.input;
  const input = {
    ...base,
    ...(world.search && { search: world.search }),
    partition: { schemaVersion: 1, partitionId, revision, state },
    simulationTime,
    attribution,
    pack: {
      schemaVersion: 1,
      packId: pack.packId,
      packVersion: pack.packVersion,
      pack: { ...pack, policy: world.policy },
    },
    policies: {
      schemaVersion: 1,
      policyVersions: { routine: pack.policy.version },
      policy: world.policy,
    },
    schedules: world.schedules,
    randomState: world.randomState,
    // A character's own rule may send it out to the far lanes.
    ...(type.startsWith("character.") && { byCharacter: true }),
    rooms: [
      { id: home, frameId: pose.frameId, exits: ["far-0"] },
      { id: "far-0", frameId: pose.frameId, exits: [] },
    ],
    branchAuthoringAuthorized: true,
    branchAuthoringDefinitions: { assets: ["portrait"] },
    ids: createDeterministicIdSource({ commandId, eventIndex: 0, randomStream: "scenario" }),
    input: {
      kind: "command",
      command: {
        ...command,
        type,
        commandId,
        target: { ...command.target, tenantId, worldId, timelineId, id: worldId },
        attribution: intent,
        expected: { partitionRevision: revision },
        payload: { schemaVersion: version, ...payload },
      },
    },
  } as unknown as WorldKernelInput;
  // The first decision of the queue is dispatched as the scheduler does it, by no one's command.
  const scheduled =
    type === "world.decision"
      ? dispatchWorldDecision(createScheduleQueue(world.schedules)[0]!)
      : undefined;
  const dispatched = scheduled && {
    input: { kind: "scheduled", scheduled },
    ids: createDeterministicIdSource({
      commandId: scheduled.commandId,
      eventIndex: 0,
      randomStream: "routine",
    }),
  };
  // Rows are hashed when the fingerprint is read: these are the rows the act left to hash.
  void world.live.fingerprint;
  const before = world.live.steps();
  const outcome = executeWorldKernel({ ...input, ...dispatched } as WorldKernelInput, {
    mode: test ? "test" : "production",
    live: world.live,
    ...(trial ? { trial } : {}),
  });
  void world.live.fingerprint;
  const steps = Object.entries(world.live.steps()).map(
    ([key, count]) => [key, count - before[key as keyof typeof before]] as const,
  );
  return { outcome, steps };
}

const corwin = { actorId: "wick.corwin" };
const [basket, can] = ["wick.basket-corwin", "wick.can-corwin"];
const plot = { ...corwin, plotId: "wick.plot-corwin" };
const other = { ...corwin, recipientId: "wick.bettany" };
/** What a command is asked here; one not listed is asked something that names people and things. */
const PAYLOADS: Readonly<Record<string, object>> = {
  "amount.divide": { objectId: "woodpile", quantity: 8 },
  "amount.join": { fromObjectId: "stack", toObjectId: "woodpile" },
  "amount.make": { ...corwin, recipeId: "fence", times: 1, fromObjectIds: ["woodpile"] },
  "amount.single": { objectId: "woodpile" },
  "boundary.exchange": {
    ...corwin,
    boundaryId: "wick.lowwater-exchange",
    direction: "export",
    kind: "food",
    objectId: basket,
    paymentObjectId: can,
    quantity: 1,
  },
  "character.call": { text: "Is anyone there?" },
  "character.go": { toSpaceId: "far-0", reason: "Someone is calling." },
  "character.turn": { towardId: "loaf" },
  "containment.put": { objectId: "ball", containerId: "bag" },
  "containment.remove": { objectId: "coin", containerId: "purse" },
  "containment.transfer": {
    objectId: "coin",
    fromContainerId: "purse",
    toContainerId: "bag",
  },
  "movement.start": {
    objectId: "wick.corwin",
    destination: { kind: "pose", pose: { ...pose, coordinates: [1_000n, 0n] } },
    unitsPerSecond: 1_000n,
  },
  "object.create": {
    object: {
      objectId: "new",
      archetypeId: "loose.thing@1",
      spatial: { spaceId: "wick.village", pose },
      containment: { kind: "object", capacity: 2 },
    },
  },
  "object.retire": { objectId: "ball", disposition: "discard" },
  "plot.grant": { ...plot, granteeActorId: "wick.bettany", uses: ["water"] },
  "plot.harvest": { ...plot, quantity: 2, toObjectId: basket },
  "plot.release": plot,
  "plot.water": { ...plot, fromObjectId: can, quantity: 1 },
  "resource.consume": { objectId: basket, consumerId: "wick.corwin", kind: "food", quantity: 1 },
  "resource.transfer": {
    fromObjectId: basket,
    toObjectId: "wick.basket-bettany",
    kind: "food",
    quantity: 1,
  },
  "social.demonstrate": { recipientId: "wick.bettany", objectId: "loaf", kind: "food" },
  "social.invite": { recipientId: "wick.bettany", destinationId: "crust" },
  "social.lead": { recipientId: "wick.bettany", destinationId: "crust" },
  "social.promise": {
    recipientId: "wick.bettany",
    text: "I will water it.",
    deadline: born.simulationTime + HOUR,
  },
  "social.tell": { recipientId: "wick.bettany", subjectId: "ball", relation: "relieves-hunger" },
  "social.wait": {},
  "trade.offer": {
    ...corwin,
    tradeId: "swap",
    toActorId: "wick.bettany",
    give: { kind: "food", objectId: basket, quantity: 1 },
    receiveObjectId: can,
    want: { kind: "water", objectId: "wick.can-bettany", quantity: 1 },
  },
  "world.advance": { targetTime: born.simulationTime + 1n, maxInputs: 64, maxEvents: 4_096 },
  "world.asset-binding.create": {
    opId: "ask-world.asset-binding.create",
    action: "create",
    target: "asset-binding",
    id: "picture",
    symbol: null,
    subjectId: { id: "ball" },
    assetId: "portrait",
  },
  "world.entity.remove": {
    opId: "ask-world.entity.remove",
    action: "remove",
    target: "entity",
    id: { id: "ball" },
  },
  "world.environment.seed": {
    opId: "ask-world.environment.seed",
    action: "seed",
    kind: "environment",
    field: "weather.rainIntensity",
    value: 2_000,
  },
  "world.weather.set": { rainIntensity: 3_000 },
};
const ASKED = {
  ...other,
  objectId: "ball",
  containerId: "bag",
  plotId: plot.plotId,
  tradeId: "swap",
};

it("runs every registered command on a place it says itself, however many things are elsewhere", () => {
  // A command that does not say what it reads is not registered, so the kernel would not start.
  const silent = new CommandRegistry({ scoped: true }).register({
    type: "world.silent",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    validatePayload: () => {},
    handler: () => [],
  } as never);
  expect(silent).toMatchObject({
    ok: false,
    error: { code: "missing-registration-part", path: "world.silent@1.scope" },
  });
  const { commands } = worldRegistryIdentity();
  expect(commands.length).toBeGreaterThan(70);

  const [small, large] = SIZES.map((size) => opened(size)) as [World, World];
  // After an act on a place, an input names the world by a stand-in that holds no things, as the
  // app's do.
  for (const world of [small, large]) {
    run(world, "first", "world.weather.set", 2, { rainIntensity: 1_000 });
    expect(world.live.current.entities).toBeUndefined();
  }
  const kept: string[] = [];
  for (const [type, version] of commands) {
    const payload = PAYLOADS[type] ?? ASKED;
    // In test mode the act is run on the whole world too, and refused if the two differ.
    const trial = small.live.hold();
    const checked = run(small, `ask-${type}`, type, version, payload, true).outcome;
    trial.undo();
    if (!checked.ok) expect([type, checked.error.path]).not.toEqual([type, "options.live.place"]);
    const [near, far] = [small, large].map((world) => {
      const hold = world.live.hold();
      const { outcome, steps } = run(world, `ask-${type}`, type, version, payload);
      hold.undo();
      const { ok, access } = outcome.ok ? { ok: true, ...outcome.result } : outcome;
      return { type, ok, access, steps, error: outcome.ok ? null : outcome.error };
    });
    expect(near!.steps).toContainEqual(["materialized", 0]);
    expect(near!.ok).toBe(checked.ok);
    expect(far).toEqual(near);
    if (checked.ok) kept.push(type);
  }
  expect(kept).toEqual(Object.keys(PAYLOADS));
});

it("passes time in the same steps at both sizes, more only for the events it brings", () => {
  const counted = SIZES.map((size) => {
    let world = opened(size);
    const spans = [60_000n, HOUR, 8n * HOUR, 24n * HOUR, 72n * HOUR];
    // Everyone chooses at the start; a look for due work an instant on then finds none.
    return [{ ms: 1n }, { ms: 1n, lazy: true }, ...spans.map((ms) => ({ ms }))].map(
      ({ ms, ...lazy }, index) => {
        const targetTime = world.live.current.simulationTime + ms;
        const payload = { targetTime, maxInputs: 1_024, maxEvents: 4_096, ...lazy };
        const { outcome, steps } = run(world, `pass-${index}`, "world.advance", 1, payload);
        if (!outcome.ok) throw new Error(outcome.error.path);
        const { access, events, schedules, updatedRandomState: randomState } = outcome.result;
        world = { ...world, schedules, randomState };
        return { events: events.map(({ type }) => type), access, steps };
      },
    );
  });
  expect(counted[1]).toEqual(counted[0]);
  const [first, quiet, ...passed] = counted[0]!;
  const total = ({ steps }: typeof quiet & {}) => steps.reduce((sum, [, count]) => sum + count, 0);
  // The weather wets the two barrels at every moment; nothing else is due.
  expect(quiet!.events).toEqual(Array(2).fill("resource.weather-integrated"));
  for (const step of [first!, ...passed]) {
    expect(step.steps).toContainEqual(["materialized", 0]);
    expect(total(step) - total(quiet!)).toBeLessThanOrEqual(6 * step.events.length);
  }
});

it("checks of one event only what it changed", () => {
  const shelter = { id: "roof", objectId: "ball", type: "clockgrove.shelter", version: 1 };
  const counted = SIZES.map((size) => {
    const world = opened(size);
    let state = world.live.state;
    /** What reducing the event checked, and each walk it took over the world's things. */
    const reduced = (event: WorldEvent) => {
      const before = checkedStateRecords();
      const walks = listWalks(SIZES[0], () => {
        state = reduceWorldEvent(state, event);
      });
      return [event.type, checkedStateRecords() - before, walks] as const;
    };
    const acts = [
      "containment.put",
      "plot.water",
      "trade.offer",
      "character.go",
      "world.weather.set",
    ];
    const events = acts.flatMap((type) => {
      const version = type === "world.weather.set" ? 2 : 1;
      const { outcome } = run(world, `one-${type}`, type, version, PAYLOADS[type]!);
      if (!outcome.ok) throw new Error(`${type} ${outcome.error.path}`);
      return outcome.result.events;
    });
    const edits = [
      { ...shelter, action: "create", value: { rainProtection: 5_000 } },
      { ...shelter, action: "update", value: { rainProtection: 6_000 } },
      { ...shelter, action: "remove", value: null },
    ].map(
      (payload) =>
        ({ ...events.at(-1)!, type: "component.authored", payload }) as unknown as WorldEvent,
    );
    // Two talks opened and ended, the last of which leaves nobody talking.
    const talks = ["exchange.opened", "exchange.ended"].flatMap((type) =>
      ["ada", "ben"].map((personaId) => {
        const talk = { actorId: "wick.bettany", personaId };
        const payload =
          type === "exchange.opened"
            ? { ...talk, until: born.simulationTime + HOUR }
            : { ...talk, by: "player" };
        return { ...events.at(-1)!, type, payload } as unknown as WorldEvent;
      }),
    );
    const checked = [...events, ...edits, ...talks].map(reduced);
    expect(state.exchanges).toBeUndefined();
    return checked;
  });
  expect(counted[1]).toEqual(counted[0]);
  // The changed records, and the neighbours their order is checked against.
  expect(Math.max(...counted[0]!.map(([, checked]) => checked))).toBeLessThanOrEqual(5);
  // The first change to a thing files the world's things by what names them, once.
  expect(counted[0]!.slice(1).flatMap(([, , walks]) => walks)).toEqual([]);
});

/** The one act's counted steps in a village changed alike at both sizes, which it must keep. */
function kept(change: Change, type: string, payload: object, version = 1) {
  const [near, far] = SIZES.map((size) => {
    const { outcome, steps } = run(opened(size, change), "one", type, version, payload);
    if (!outcome.ok) throw new Error(`${type} ${outcome.error.path}`);
    return { events: outcome.result.events, access: outcome.result.access, steps };
  });
  expect(far).toEqual(near);
  // In test mode the whole world must give the same.
  const checked = run(opened(SIZES[0], change), "one", type, version, payload, true).outcome;
  expect(checked.ok || checked.error).toBe(true);
  return near!;
}

const sent = (made: WorldEntity, spaceId: string): WorldEntity => {
  const { locationId: _locationId, ...rest } = made;
  return { ...rest, spaceId } as WorldEntity;
};

it("waters a plot whatever room another declared plant is in", () => {
  const things = (near: Things) =>
    near.map((made) => (made.objectId === "wick.crop-green-4" ? sent(made, "far-0") : made));
  const { events } = kept({ things }, "plot.water", PAYLOADS["plot.water"]!);
  // The pack counts watering as tending.
  expect(events.slice(-2).map(({ type }) => type)).toEqual(["plot.watered", "claim.tended"]);
});

it("reads no room for a word that is also a distant thing's id", () => {
  const far = (made: WorldEntity, index: number) =>
    index === 0 ? ({ ...made, objectId: "water" } as WorldEntity) : made;
  kept({ far }, "social.promise", { ...PAYLOADS["social.promise"]!, text: "water" });
  kept({ far }, "trade.offer", PAYLOADS["trade.offer"]!);
  kept({ far }, "world.asset-binding.create", {
    ...PAYLOADS["world.asset-binding.create"]!,
    opId: "water",
    symbol: "water",
  });
});

/** Zeb and what is theirs, in a room whose size grows with the world's. */
const zebAway = (near: Things) =>
  near.map((made) => (/zeb/u.test(made.objectId) ? sent(made, "far-0") : made));

it("reads no room of someone an act only names", () => {
  const change = { things: zebAway };
  kept(change, "plot.grant", { ...PAYLOADS["plot.grant"]!, granteeActorId: "wick.zeb" });
  const offer = {
    ...PAYLOADS["trade.offer"]!,
    toActorId: "wick.zeb",
    want: { kind: "water", objectId: "wick.can-zeb", quantity: 1 },
  };
  const { events } = kept(change, "trade.offer", offer);
  const { actorId: _actor, ...payload } = events[0]!.payload as { actorId?: string };
  const stands = { deadline: born.simulationTime + HOUR };
  const state = { trades: [{ ...payload, ...corwin, ...stands }] };
  kept({ ...change, state }, "trade.withdraw", { ...corwin, tradeId: "swap" });
  // Zeb's offer turned down, and one made to a visitor whose bed is in that room.
  const zebs = { ...payload, actorId: "wick.zeb", toActorId: "wick.corwin", ...stands };
  const { events: no } = kept({ ...change, state: { trades: [zebs] } }, "trade.decline", {
    ...corwin,
    tradeId: "swap",
  });
  expect(no.map(({ type }) => type)).toEqual(["trade.declined"]);
  const { toActorId: _to, ...unnamed } = offer;
  const { access } = kept(
    {
      things: (near) =>
        near.map((made) => (/-green-1$/u.test(made.objectId) ? sent(made, "far-0") : made)),
      state: visited(),
    },
    "trade.offer",
    {
      ...unnamed,
      toPersonaId: "ada",
      want: { kind: "water", objectId: "wick.can-green-1", quantity: 1 },
    },
  );
  const read = access!.reads.filter(([table, id]) => table === "thing" && /-green-1$/u.test(id));
  expect(read).toEqual([
    ["thing", "wick.can-green-1"],
    ["thing", "wick.crop-green-1"],
  ]);
});

/** The first open bed held by a visitor, ada, who lets Tamsin help. */
const visited = () => ({
  plots: born.plots!.map((entry) =>
    entry.plotId === "wick.plot-green-1"
      ? {
          ...entry,
          holderPersonaId: "ada",
          grants: [{ actorId: "wick.tamsin", uses: ["harvest"] }],
        }
      : entry,
  ),
});

it("holds a resident from its work while a player talks with it, and no other", () => {
  const until = 6n * HOUR + HOUR / 3n;
  const talking = { exchanges: [{ actorId: "wick.bettany", personaId: "ada", until }] };
  const morning = { targetTime: 6n * HOUR + (3n * HOUR) / 4n, maxInputs: 1_024, maxEvents: 4_096 };
  const watered = (state: object) => {
    const { events } = kept({ state }, "world.advance", morning);
    const at = (actorId: string) =>
      events.find(
        ({ type, attribution }) =>
          type === "plot.watered" && attribution.effectiveActorId === actorId,
      )!.simulationTime;
    return { bettany: at("wick.bettany"), tamsin: at("wick.tamsin") };
  };
  const [free, held] = [watered({}), watered(talking)];
  expect(free.bettany).toBeLessThan(until);
  expect(held.bettany).toBeGreaterThanOrEqual(until);
  expect(held.tamsin).toBe(free.tamsin);
});

it("counts committed hands when a resident accepts a player offer without general carrying", () => {
  const ada = { kind: "persona", personaId: "ada" };
  // The can and two small things need both hands when Corwin pours the water.
  const answer = (steady: boolean) => {
    const world = opened(SIZES[0], {
      things: (near) =>
        near.map((item) =>
          ["ball", "bag", "wick.can-green-1"].includes(item.objectId)
            ? ({ ...item, heldBy: ada } as WorldEntity)
            : item,
        ),
      state: {
        ...visited(),
        ...(steady && {
          waySupport: [
            { spaceId: home, exit: "gate", by: "ben", helper: ada, help: "steady", agreed: true },
          ],
        }),
        trades: [
          {
            tradeId: "water-in-hand",
            personaId: "ada",
            toActorId: "wick.corwin",
            receiveObjectId: "wick.can-green-1",
            give: { kind: "food", objectId: "wick.basket-green-1", quantity: 1 },
            want: { kind: "water", objectId: can, quantity: 1 },
            deadline: born.simulationTime + 24n * HOUR,
          },
        ],
      },
    });
    const map = { carrying: false, spaces: [], entities: [], spaceDefinitions: [] };
    const { outcome } = run(
      { ...world, search: { map } as unknown as WorldKernelInput["search"] },
      "answer",
      "world.advance",
      1,
      { targetTime: 6n * HOUR + HOUR / 4n, maxInputs: 1_024, maxEvents: 4_096 },
    );
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    return outcome.result.events
      .filter(
        ({ type, payload }) =>
          type.startsWith("trade.") && (payload as { tradeId: string }).tradeId === "water-in-hand",
      )
      .map(({ type }) => type);
  };
  expect(answer(false)).toEqual(["trade.settled"]);
  expect(answer(true)).toEqual([]);
});

it("lives a resident's working morning on the rooms of those who decide, as the whole world does", () => {
  const { work, ...utility } = pack.policy.utility!;
  const asks = (tradeId: string, toActorId: string, mine: string, quantity: number) => ({
    tradeId,
    personaId: "ada",
    give: { kind: "food", objectId: "wick.basket-green-1", quantity: 1 },
    receiveObjectId: "wick.can-green-1",
    toActorId,
    want: { kind: "water", objectId: mine, quantity },
    deadline: born.simulationTime + 24n * HOUR,
  });
  const change = {
    // Zeb lives elsewhere, and is offered what he cannot take from there. Sorrel has no food.
    things: (near: Things) =>
      near.map((made) =>
        /zeb/u.test(made.objectId)
          ? sent(made, "zebs")
          : made.objectId === "wick.basket-sorrel"
            ? ({ ...made, resource: { kind: "food", quantity: 0 } } as WorldEntity)
            : made,
      ),
    // A resident's work is in its room: it reads no food elsewhere, however much there is.
    far: (made: WorldEntity) =>
      ({ ...made, resource: { kind: "food", quantity: 1 } }) as WorldEntity,
    // The market is held in the day's first half hour, and Sorrel does nothing but trade.
    policy: {
      utility: {
        ...utility,
        work: {
          ...work!,
          market: { startMs: 6n * HOUR, endMs: 6n * HOUR + HOUR / 2n },
          residents: work!.residents.map((resident) =>
            resident.actorId === "wick.sorrel"
              ? { actorId: resident.actorId, tasks: ["trade"] }
              : resident,
          ),
        },
      },
    },
    state: {
      ...visited(),
      trades: [
        asks("a", "wick.corwin", can!, 1),
        asks("b", "wick.dellis", "wick.can-dellis", 9),
        asks("c", "wick.zeb", "wick.can-zeb", 1),
      ],
    },
  };
  const morning = { targetTime: 6n * HOUR + (3n * HOUR) / 4n, maxInputs: 1_024, maxEvents: 4_096 };
  const { events, steps } = kept(change, "world.advance", morning);
  expect(steps).toContainEqual(["materialized", 0]);
  const did = events.map(({ type, payload, attribution }) => {
    const { tradeId, toObjectId } = payload as { tradeId?: string; toObjectId?: string };
    return [type, toObjectId ?? tradeId?.slice(0, 14), attribution.effectiveActorId].join(" ");
  });
  expect(did).toEqual(
    expect.arrayContaining([
      "trade.settled a wick.corwin",
      "trade.declined b wick.dellis",
      "trade.declined c wick.zeb",
      "trade.offered resident-offer wick.sorrel",
      "resource.transferred wick.basket-green-1 wick.tamsin",
      "resource.transferred wick.larder wick.bettany",
      "resource.transferred wick.can-bettany wick.bettany",
      "plot.watered  wick.bettany",
    ]),
  );
  // The recorded morning leads there too, no event of it on the whole world.
  let state = village(SIZES[0], change);
  const live = LiveWorld.from(state);
  for (const event of events) {
    live.replay(event);
    state = reduceWorldEvent(state, event);
  }
  expect(live.steps().materialized).toBe(0);
  expect(live.stateHash).toBe(worldStateFingerprint(state));
});

it("reads the room of no one a step stops before", () => {
  const things = zebAway;
  const step = { targetTime: born.simulationTime + 1n, maxInputs: 1, maxEvents: 4_096 };
  const [given, reversed] = [false, true].map((order) =>
    kept({ things, reversed: order }, "world.advance", step),
  );
  expect(given!.access!.reads).not.toContainEqual(["thing", "zz-00000"]);
  expect(reversed).toEqual(given);
});

it("asks what a step stopped part-way would do, whole, and leaves the world as it was", () => {
  const step = { targetTime: born.simulationTime + 1n, maxInputs: 1, maxEvents: 4_096 };
  const world = opened(SIZES[0], { things: zebAway });
  const { stateHash } = world.live;
  const [asked, checked] = [false, true].map((test) => {
    const { outcome } = run(world, "one", "world.advance", 1, step, test, true);
    if (!outcome.ok) throw new Error(outcome.error.path);
    return outcome.result;
  });
  expect(world.live.stateHash).toBe(stateHash);

  const { outcome } = run(world, "one", "world.advance", 1, step);
  if (!outcome.ok) throw new Error(outcome.error.path);
  const { access: _access, ...done } = outcome.result;
  expect(done.complete).toBe(false);
  expect(done.events.length).toBeGreaterThan(0);
  expect(world.live.stateHash).not.toBe(stateHash);
  // Read only now: a trial's state is still what it asked about once the world has moved on.
  expect(asked!.state.entities).toHaveLength(SIZES[0]);
  for (const trial of [asked!, checked!]) expect({ ...trial }).toEqual(done);
});

/** Corwin's word to go to the lane `after` so long, with the purse. */
const errand = (after: bigint) => ({
  promiseId: "errand",
  promisorId: "wick.corwin",
  recipientId: "ada",
  text: "Corwin will go after that.",
  createdAt: born.simulationTime,
  deadline: born.simulationTime + after,
  task: {
    kind: "go",
    spaceId: "wick.lane",
    frameId: pose.frameId,
    carried: ["purse"],
    inside: ["coin", basket, can],
    led: [],
  },
});

it("keeps a promise to go on the place of whoever goes and what they carry", () => {
  const createdAt = born.simulationTime;
  const change = { state: { promises: [errand(1_000n)] } };
  const step = { targetTime: createdAt + 2_000n, maxInputs: 64, maxEvents: 4_096 };
  const { events, steps } = kept(change, "world.advance", step);
  expect(steps).toContainEqual(["materialized", 0]);
  expect(events.map(({ type }) => type)).toContain("social.promise-kept");
  // The recorded events lead there too, none of them walking the world's things.
  let state = village(SIZES[1], change);
  const replayed = LiveWorld.from(state);
  const walks = events.map((event) => {
    replayed.replay(event);
    return listWalks(SIZES[1], () => {
      state = reduceWorldEvent(state, event);
    });
  });
  expect(walks.slice(1).flat()).toEqual([]);
  expect(replayed.steps().materialized).toBe(0);
  for (const id of ["wick.corwin", basket, can, "purse", "coin"]) {
    expect(replayed.thing(id)?.spaceId).toBe("wick.lane");
    expect(state.entities.find(({ objectId }) => objectId === id)?.spaceId).toBe("wick.lane");
  }
});

it("reads who goes as they promised only when their time is passed, and none who shelter with them", () => {
  const minute = 60_000n;
  const goers = new Set<string>(["wick.corwin", basket!, can!, "purse", "coin"]);
  const under = (made: WorldEntity) =>
    ({ ...sent(made, "far-0"), locationId: "roof" }) as WorldEntity;
  const change = {
    things: (near: Things) => [
      ...near.map((made) => (goers.has(made.objectId) ? under(made) : made)),
      thing("roof", "far-0", { shelter: { rainProtection: 10_000 } }),
    ],
    // Everything else in the world shelters where they do.
    far: under,
    state: { promises: [errand(5n * minute)] },
    idle: HOUR,
  };
  const pass = (ms: bigint, more: object = {}) =>
    kept(change, "world.advance", {
      targetTime: born.simulationTime + ms,
      maxInputs: 64,
      maxEvents: 4_096,
      ...more,
    });
  const read = ({ access }: ReturnType<typeof kept>) =>
    [...goers].filter((id) =>
      access!.reads.some(([table, key]) => table === "thing" && key === id),
    );

  const rain = kept(change, "world.weather.set", PAYLOADS["world.weather.set"]!, 2);
  const early = pass(minute);
  const due = pass(6n * minute);
  // Every actor is read with any place.
  for (const act of [rain, early]) expect(read(act)).toEqual(["wick.corwin"]);
  expect(read(due)).toEqual([...goers]);
  expect(due.events.map(({ type }) => type)).toContain("social.promise-kept");
  // A walk reads whoever may go before it ends.
  const walk = { ...PAYLOADS["movement.start"]!, objectId: "wick.bettany" };
  expect(read(kept(change, "movement.start", walk))).toEqual(
    pack.policy.decisionIntervalMs < 5n * minute ? read(rain) : [...goers],
  );

  // A scheduled decision passes the time until it is due.
  const decided = kept(change, "world.decision", { actorId: "wick.bettany" });
  expect(read(decided)).toEqual([...goers]);
  expect(decided.events.map(({ type }) => type)).toContain("social.promise-kept");

  // The recorded promise leads there in the same steps too, reading neither room.
  const replayed = SIZES.map((size) => {
    let state = village(size, change);
    const live = LiveWorld.from(state);
    return due.events.flatMap((event) => {
      const before = Object.entries(live.steps());
      const { reads } = live.replay(event);
      const after = new Map(Object.entries(live.steps()));
      state = reduceWorldEvent(state, event);
      if (event.type !== "social.promise-kept") return [];
      expect(live.stateHash).toBe(worldStateFingerprint(state));
      return [[reads, before.map(([key, count]) => [key, after.get(key)! - count])]];
    });
  });
  expect(replayed[0]).toHaveLength(1);
  expect(replayed[1]).toEqual(replayed[0]);
});

it("lapses claims on the crops and rooms they are on, and ends a plot's helpers and offers", () => {
  const { claims } = pack.policy.plots!;
  const deadline = born.simulationTime + 1_000n;
  const due = (place: string, id: string, standing: string) => ({
    place,
    id,
    tendedAt: born.simulationTime,
    tendedBy: "ada",
    act: "claim",
    warnAt: born.simulationTime + 500n,
    deadline,
    standing,
  });
  const built = (spaceId: string) => ({
    spaceId,
    fromSpaceId: "wick.village",
    exit: spaceId,
    returnExit: "back",
    name: spaceId,
    description: "Four walls.",
    entry: "open",
    admitted: [],
  });
  const goods = (kind: string, objectId: string) => ({ kind, objectId, quantity: 1 });
  const hands = {
    personaId: "ada",
    toPersonaId: "ben",
    give: goods("log", "stack"),
    want: goods("fence", "ball"),
    deadline: born.simulationTime + 24n * HOUR,
  };
  const holds = (personaId: string) => ({ heldBy: { kind: "persona", personaId } });
  const inHand: Record<string, object> = {
    stack: holds("ada"),
    ball: { ...holds("ben"), resource: { kind: "fence", quantity: 1 } },
  };
  const food = goods("food", "wick.basket-green-1");
  const change = {
    things: (near: Things) => [
      ...near.map((made) => ({ ...made, ...inHand[made.objectId] }) as WorldEntity),
      thing("stool", "lot-2"),
    ],
    state: {
      ...visited(),
      claims: [
        due("plot", "wick.plot-green-1", claims!.standing),
        due("space", "lot-1", "clears"),
        due("space", "lot-2", "clears"),
      ],
      commons: {
        owners: ["lot-1", "lot-2"].map((spaceId) => ({ spaceId, personaIds: ["ada"] })),
        rooms: [built("lot-1"), built("lot-2")],
        consumed: [],
        objects: [],
        settings: [],
        proposals: [],
        made: 0,
        proposed: 0,
      },
      trades: [
        {
          ...hands,
          tradeId: "a",
          give: hands.want,
          want: food,
          toPersonaId: "ada",
          personaId: "ben",
        },
        {
          tradeId: "b",
          actorId: "wick.corwin",
          toPersonaId: "ada",
          give: goods("water", can!),
          receiveObjectId: basket,
          want: food,
          deadline: hands.deadline,
        },
        { ...hands, tradeId: "c" },
        { ...hands, tradeId: "d", give: food },
      ],
    },
    idle: HOUR,
  };
  const step = { targetTime: deadline, maxInputs: 64, maxEvents: 4_096 };
  const { events, steps, access } = kept(change, "world.advance", step);
  expect(steps).toContainEqual(["materialized", 0]);
  // Offers of the bed's food and water lapse with it, and both sides are named to be told.
  const ended = events.flatMap(({ type, payload }) => (type === "trade.lapsed" ? [payload] : []));
  expect(ended).toMatchObject(["a", "b", "d"].map((tradeId) => ({ tradeId, reason: "goods" })));
  const lapsed = events.filter(({ type }) => type === "claim.lapsed");
  expect(lapsed.map(({ payload }) => (payload as { standing: string }).standing)).toEqual([
    "restarts",
    "clears",
    "stays",
  ]);
  // What lies in a room says whether it clears, so it is read when its claim is due and not before.
  const reads = (read: typeof access) => read!.reads.some(([, id]) => id === "stool");
  expect(reads(access)).toBe(true);
  const before = { ...step, targetTime: deadline - 1n };
  const early = run(opened(SIZES[0], change), "early", "world.advance", 1, before).outcome;
  expect(early.ok && reads(early.result.access)).toBe(false);
  expect(early.ok).toBe(true);

  // The recorded lapses lead there too, each checking only what it changed.
  const counted = SIZES.map((size) => {
    let state = village(size, change);
    const live = LiveWorld.from(state);
    const checked = events.map((event) => {
      live.replay(event);
      const before = checkedStateRecords();
      state = reduceWorldEvent(state, event);
      return checkedStateRecords() - before;
    });
    expect(live.steps().materialized).toBe(0);
    expect(live.stateHash).toBe(worldStateFingerprint(state));
    const bed = state.plots!.find(({ plotId }) => plotId === "wick.plot-green-1")!;
    expect([bed.holderPersonaId, bed.helpers, bed.grants]).toEqual([undefined, undefined, []]);
    // Only the offer of what is in their hands, for the like, still stands.
    expect(state.trades!.map(({ tradeId }) => tradeId)).toEqual(["c"]);
    expect(state.commons!.rooms.map(({ spaceId }) => spaceId)).toEqual(["lot-2"]);
    expect(state.claims).toBeUndefined();
    return checked;
  });
  expect(counted[1]).toEqual(counted[0]);
});

it("settles an encounter under the shelter that covers where it sends someone", () => {
  const [playerId, residentId] = ["wick.corwin", "wick.bettany"];
  const sends = { playerTo: "gate", residentTo: "loaf", memory: "They left." };
  const party = { id: "standoff", playerId, residentId };
  const world = opened(SIZES[0], {
    things: (near) => [
      ...near.map((made) =>
        made.objectId === playerId || made.objectId === residentId
          ? { ...sent(made, home), pose: beside }
          : made,
      ),
      thing("gate", home),
      thing("roof", home, { shelter: { rainProtection: 10_000, coverRadius: 1n } }),
    ],
    state: { confrontations: [{ ...party, phase: "ready" }], confrontationMemories: [] },
    policy: {
      confrontations: [
        {
          ...party,
          kind: "standoff",
          at: "loaf",
          tell: "A look.",
          outcomes: { win: sends, lose: sends },
        },
      ],
    },
  });
  for (const [type, more] of [
    ["confrontation.start", {}],
    ["confrontation.act", { action: "act" }],
  ] as const) {
    const { outcome } = run(world, type, type, 1, { id: "standoff", ...more }, true);
    expect([type, outcome.ok || outcome.error]).toEqual([type, true]);
  }
  expect(world.live.thing(playerId!)).toMatchObject({ pose, locationId: "roof" });
});

it("records every food, water and shelter in the world with a decision of someone with no working day", () => {
  const { work: _work, ...utility } = pack.policy.utility!;
  const policy = { utility };
  const far = (made: WorldEntity) =>
    ({ ...made, resource: { kind: "food", quantity: 1 } }) as WorldEntity;
  const step = { targetTime: born.simulationTime + 1n, maxInputs: 1, maxEvents: 4_096 };
  // Their ids are kept in order, so a decision sorts only the others, however many are sought.
  const sorted = [256, 512].map((size) => {
    const { outcome, steps } = run(opened(size, { far, policy }), "one", "world.advance", 1, step);
    expect(outcome.ok).toBe(true);
    return new Map(steps).get("sorted");
  });
  expect(sorted[1]).toBe(sorted[0]);
  const world = opened(256, { far, policy });
  const sought = world.live.state.entities
    .filter(
      ({ resource, shelter }) =>
        resource?.kind === "food" || resource?.kind === "water" || shelter !== undefined,
    )
    .map(({ objectId }) => objectId);
  expect(sought.length).toBeGreaterThan(128);
  const { outcome } = run(world, "one", "world.advance", 1, step, true);
  if (!outcome.ok) throw new Error(outcome.error.path);
  const [first] = outcome.result.decisionDrafts as unknown as readonly {
    readonly decision: { readonly candidates: readonly { action: { targetObjectId?: string } }[] };
  }[];
  const targets = first!.decision.candidates.map(({ action }) => action.targetObjectId);
  expect(targets).toEqual(expect.arrayContaining(sought));
});

it("refuses a new thing while anything in the world has an asset bound to it", () => {
  const binding = { bindingId: "picture", subjectId: "zz-00000", assetId: "portrait" };
  const world = opened(SIZES[0], { state: { assetBindings: [binding] } });
  for (const test of [true, false]) {
    const { outcome } = run(world, "new", "object.create", 1, PAYLOADS["object.create"]!, test);
    expect(outcome).toMatchObject({ ok: false, error: { path: "payload.object.spatial.pose" } });
  }
});

it("counts what acts made, and the names given, in the whole world, and replays amounts on a place", () => {
  // As many as acts may have made but one, and a name already taken, in rooms no act here reads.
  const far = (made: WorldEntity, index: number) =>
    index >= 1_023
      ? made
      : ({
          ...made,
          resource: { kind: "log", quantity: 1 },
          made: true,
          ...(index === 0 && { individual: { name: "Bramble" } }),
        } as WorldEntity);
  const world = opened(1_500, { far });
  const single = (id: string) =>
    run(world, id, "amount.single", 1, PAYLOADS["amount.single"]!, true).outcome;
  const first = single("first");
  if (!first.ok) throw new Error(first.error.path);
  expect(first.result.events[0]!.payload).toMatchObject({ name: "Clover" });
  expect(single("second")).toMatchObject({ ok: false, error: { path: "payload.objectId" } });

  for (const type of ["amount.divide", "amount.join", "amount.make", "amount.single"]) {
    let state = village(SIZES[0]);
    const live = LiveWorld.from(state);
    for (const event of kept({}, type, PAYLOADS[type]!).events) {
      live.replay(event);
      state = reduceWorldEvent(state, event);
    }
    expect([type, live.steps().materialized]).toEqual([type, 0]);
    expect(live.stateHash).toBe(worldStateFingerprint(state));
  }
});

it("puts down what a heap held when a rule uses up the last of it, wherever it is", () => {
  const nextAt = born.simulationTime + 1_000n;
  const settle = { objectId: "heap", kind: "log", change: "use", quantity: 1 };
  const change = {
    things: (near: Things) => [
      ...near,
      thing("heap", "far-0", {
        containment: { kind: "object", capacity: 1 },
        resource: { kind: "log", quantity: 1 },
        made: true,
      }),
      thing("nest", "far-0", {
        containment: { kind: "object", capacity: 1, containerId: "heap" },
      }),
    ],
    state: { processes: [{ processId: "fire", nextAt }] },
    policy: {
      processes: [
        {
          id: "fire",
          principalId: "fire-principal",
          firstAtMs: nextAt,
          periodMs: HOUR,
          command: { type: "amount.settle", payload: { schemaVersion: 1, ...settle } },
        },
      ],
    },
    idle: HOUR,
  };
  const world = opened(SIZES[0], change);
  const step = { targetTime: nextAt, maxInputs: 64, maxEvents: 4_096 };
  const { outcome } = run(world, "one", "world.advance", 1, step, true);
  if (!outcome.ok) throw new Error(outcome.error.path);
  expect(outcome.result.events.map(({ type }) => type)).toContain("amount.settled");
  expect(world.live.thing("heap")).toBeUndefined();
  expect(world.live.thing("nest")!.containment).toEqual({ kind: "object", capacity: 1 });
});
