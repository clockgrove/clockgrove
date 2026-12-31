// test-tier: 0
// test-seconds: 3
// test-claim: Declared kinds divide, join, are given, stored, made into things and sold by whole
//   units, one leaves a group and joins it again, a group dies with its count told, and a month of rules settles as it is lived
//   A debtor’s deposits reduce the amount due. Refills rearm light notices and payment respects the receiving capacity.

import {
  answerDelivery,
  createWorldState,
  decodeWorldScenario,
  deriveEnvironmentState,
  type Holder,
  initialBoundaryExchanges,
  offerDelivery,
  reduceWorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { kernelEventAbout, perceivedRuleEvents, worldPerceptions } from "../src/index.js";
import { MADE_AMOUNTS_MAX } from "../src/world/amount-rules.js";
import {
  checkWorldInvariants,
  executeWorldKernel,
  type WorldKernelInput,
  type WorldSemanticEvent,
} from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import { baseSpec, ecologySample, type Loose, quantityOf } from "./ecology.scenario.js";
import {
  advanceInput,
  applyCommand,
  type EnvironmentWorld,
  materialState,
  routineTracesOf,
  runChain,
  runLive,
} from "./environment.scenario.js";
import {
  eventsOf,
  lifeChain,
  lifecycleSample,
  lifeWorldFromSample,
  SURE_SPEC,
} from "./lifecycle.scenario.js";
import { scenarioInput, stateHash } from "./weather-needs.scenario.js";

const kind = (one: string, many: string, more: Loose = {}) => ({
  kind: one,
  one,
  many,
  mass: 1000,
  splits: true,
  archetypeId: "reference.bowl@1",
  ...more,
});
const KINDS = [
  kind("log", "logs"),
  kind("sheep", "sheep", { names: ["Bramble", "Clover"] }),
  kind("coin", "coins", { mass: 5 }),
  kind("fence", "fences"),
  kind("anvil", "anvils", { splits: false }),
  kind("soldier", "soldiers"),
  kind("sheaf", "sheaves"),
  kind("constructor", "constructors"),
];
const DAY = 10_000;

/** `[id, kind, quantity]` of everything here that comes in an amount. */
type Heap = readonly [id: string, kind: string, quantity: number];

async function amountsWorld(heaps: readonly Heap[], change: (sample: Loose) => void = () => {}) {
  const sample = ecologySample(
    baseSpec({
      actors: [["maker", null]],
      intervalMs: 5000,
      segments: [
        [DAY, 0, "cold"],
        [DAY, 0, "mild"],
      ],
    }),
  );
  const { policy } = sample.pack;
  policy.amounts = {
    schemaVersion: 1,
    kinds: KINDS,
    recipes: [
      {
        id: "fence",
        name: "A fence",
        uses: [{ kind: "log", quantity: 3 }],
        makes: { kind: "fence", quantity: 1 },
      },
    ],
  };
  const maker = sample.initialState.entities.find((each: Loose) => each.objectId === "maker");
  maker.containment = { kind: "persona-inventory", capacity: 8 };
  for (const [objectId, name, quantity] of heaps)
    sample.initialState.entities.push({
      objectId,
      archetypeId: "reference.bowl@1",
      pose: maker.pose,
      spaceId: "zone",
      containment: { kind: "object", capacity: 1 },
      resource: { kind: name, quantity },
      ...(objectId.startsWith("part-") && { made: true }),
    });
  change(sample);
  const decoded = decodeWorldScenario(sample, await stateHash(sample));
  const { pack } = decoded;
  const initialState = createWorldState({
    ...decoded.initialState,
    environment: deriveEnvironmentState(pack.policy.environment!, 0n as never),
    ...(pack.policy.boundaryExchanges && {
      boundaryExchanges: initialBoundaryExchanges(pack.policy.boundaryExchanges),
    }),
  });
  const template = await scenarioInput(undefined, 0, 32, {}, 32, { pack, initialState });
  const world: EnvironmentWorld = {
    template,
    state: template.partition.state,
    schedules: template.schedules,
  };
  return world;
}

let sequence = 0;
/** One command against the world, done by `actor` when it is one who does it. */
function command(world: EnvironmentWorld, type: string, payload: Loose, actor?: string) {
  const id = `amounts-${sequence++}`;
  const base = advanceInput(world, id, world.state.simulationTime);
  const input = containmentInput(base, type, { schemaVersion: 1, ...payload }, id);
  if (actor === undefined || input.input.kind !== "command")
    return input as unknown as WorldKernelInput;
  const attribution = { ...input.attribution, effectiveActorId: actor };
  const { authorityDecisionId: _authority, ...intent } = attribution;
  return {
    ...input,
    attribution,
    input: { ...input.input, command: { ...input.input.command, attribution: intent } },
  } as unknown as WorldKernelInput;
}

/** How much of each kind the world's things hold, counted from the things alone. */
function totals({ entities }: WorldState) {
  const held: Record<string, number> = {};
  for (const { resource } of entities)
    if (resource) held[resource.kind] = (held[resource.kind] ?? 0) + resource.quantity;
  return held;
}

type Told = readonly [type: string, payload: Loose];
const story = (events: readonly WorldSemanticEvent[]) =>
  events
    .filter(({ type }) => type.startsWith("amount.") || type.startsWith("resource."))
    .map(({ type, payload }) => [type, payload]);

it("credits only the acting debtor for units placed in the agreed store and replays the balance", async () => {
  const debtor = { kind: "character", objectId: "maker" } as Holder;
  const creditor = { kind: "persona", personaId: "buyer" } as Holder;
  let world = await amountsWorld(
    [
      ["woodpile", "log", 20],
      ["reserve", "log", 5],
      ["loose", "log", 5],
      ["stack", "log", 4],
    ],
    ({ pack }) => {
      pack.policy.ownership = {
        schemaVersion: 1,
        belongings: [
          { objectId: "woodpile", owner: debtor },
          { objectId: "reserve", owner: creditor },
          { objectId: "stack", owner: creditor },
        ],
      };
    },
  );
  const at = world.state.simulationTime;
  const offered = offerDelivery(
    [],
    {
      deliveryId: "logs",
      debtor,
      creditor,
      give: { kind: "log", quantity: 5 },
      storeId: "stack",
      deadline: (at + 10000n) as typeof at,
    },
    debtor,
    at,
  )!;
  const deliveries = answerDelivery(offered, "logs", creditor, "accept", at)!;
  const start = createWorldState({ ...world.state, deliveries });
  world = { ...world, state: start };
  const transfer = { fromObjectId: "woodpile", toObjectId: "stack", kind: "log", quantity: 2 };
  for (const fromObjectId of ["reserve", "loose"]) {
    const moved = applyCommand(
      world,
      command(world, "resource.transfer", { ...transfer, fromObjectId, quantity: 5 }, "maker"),
    );
    expect(moved.world.state.entities.find((e) => e.objectId === "stack")?.resource?.quantity).toBe(
      9,
    );
    expect(moved.world.state.deliveries).toEqual(deliveries);
    expect(moved.events.reduce(reduceWorldEvent, start)).toEqual(moved.world.state);
  }
  const other = applyCommand(world, command(world, "resource.transfer", transfer));
  expect(other.world.state.deliveries).toEqual(deliveries);
  const partial = applyCommand(world, command(world, "resource.transfer", transfer, "maker"));
  expect(partial.world.state.deliveries).toMatchObject([{ remaining: 3 }]);
  const full = applyCommand(
    partial.world,
    command(
      partial.world,
      "amount.join",
      { fromObjectId: "woodpile", toObjectId: "stack" },
      "maker",
    ),
  );
  expect(full.world.state.deliveries).toBeUndefined();
  expect([...partial.events, ...full.events].reduce(reduceWorldEvent, start)).toEqual(
    full.world.state,
  );
});

it("divides, joins, gives, makes and sells by whole units, and lets one leave its group and return", async () => {
  let world = await amountsWorld(
    [
      ["woodpile", "log", 20],
      ["stack", "log", 4],
      ["flock", "sheep", 40],
      ["purse", "coin", 6],
      ["anvils", "anvil", 2],
    ],
    ({ pack, initialState }) => {
      for (const { objectId, containment } of initialState.entities)
        if (objectId === "stack" || objectId === "purse") containment.containerId = "maker";
      pack.policy.boundaryExchanges = [
        {
          id: "market",
          name: "The market",
          kind: "log",
          supply: 0,
          absorb: 50,
          actorIds: ["maker"],
          payment: { kind: "coin", perUnit: 2, purse: 100 },
        },
      ];
    },
  );
  const start = world.state;
  const events: WorldSemanticEvent[] = [];
  const act = (type: string, payload: Loose, actor?: string) => {
    const run = applyCommand(world, command(world, type, payload, actor));
    world = run.world;
    events.push(...run.events);
    return story(run.events) as unknown as [Told, Told];
  };
  const refused = (type: string, payload: Loose, actor?: string) => {
    const outcome = executeWorldKernel(command(world, type, payload, actor), { mode: "test" });
    return outcome.ok ? "done" : [outcome.error.path, outcome.error.check];
  };

  // Eight logs leave the pile as one new thing, and go back into another.
  const [[, divided]] = act("amount.divide", { objectId: "woodpile", quantity: 8 });
  expect(divided).toMatchObject({ fromObjectId: "woodpile", kind: "log", quantity: 8 });
  const eight = divided.objectId as string;
  expect([quantityOf(world.state, "woodpile"), quantityOf(world.state, eight)]).toEqual([12, 8]);
  expect(act("amount.join", { fromObjectId: eight, toObjectId: "stack" })).toEqual([
    ["amount.joined", { fromObjectId: eight, toObjectId: "stack", kind: "log", quantity: 8 }],
  ]);
  expect(world.state.entities.some(({ objectId }) => objectId === eight)).toBe(false);
  // Some are passed from one heap to another as food and water are.
  act("resource.transfer", {
    fromObjectId: "woodpile",
    toObjectId: "stack",
    kind: "log",
    quantity: 2,
  });
  expect(totals(world.state)).toEqual({ log: 24, sheep: 40, coin: 6, anvil: 2 });

  // Three logs each become a fence, and nothing else does.
  const [[, made]] = act(
    "amount.make",
    { actorId: "maker", recipeId: "fence", times: 2, fromObjectIds: ["stack"] },
    "maker",
  );
  expect(made.used).toEqual([{ objectId: "stack", kind: "log", quantity: 6 }]);
  expect(totals(world.state)).toEqual({ log: 18, sheep: 40, coin: 6, anvil: 2, fence: 2 });
  // Logs sold leave the world at its edge, to the unit, for coin.
  const [[, sold], [, paid]] = act(
    "boundary.exchange",
    {
      boundaryId: "market",
      actorId: "maker",
      objectId: "stack",
      direction: "export",
      kind: "log",
      quantity: 5,
      paymentObjectId: "purse",
    },
    "maker",
  );
  expect(sold).toMatchObject({ direction: "export", kind: "log", quantity: 5 });
  expect(paid).toMatchObject({ objectId: "purse", kind: "coin", quantity: 10 });
  expect(totals(world.state)).toEqual({ log: 13, sheep: 40, coin: 16, anvil: 2, fence: 2 });

  // One leaves the flock with a name of its own, and what it was is told when it returns.
  const [[, left]] = act("amount.single", { objectId: "flock" });
  expect(left).toMatchObject({ fromObjectId: "flock", quantity: 1, name: "Bramble" });
  const bramble = world.state.entities.find(({ objectId }) => objectId === left.objectId)!;
  expect([bramble.individual, bramble.resource]).toEqual([
    { name: "Bramble" },
    { kind: "sheep", quantity: 1 },
  ]);
  expect(quantityOf(world.state, "flock")).toBe(39);
  expect(refused("amount.join", { fromObjectId: "flock", toObjectId: left.objectId })).toEqual([
    "payload.toObjectId",
    "amount.rule@1",
  ]);
  expect(act("amount.join", { fromObjectId: left.objectId, toObjectId: "flock" })).toEqual([
    [
      "amount.joined",
      {
        fromObjectId: left.objectId,
        toObjectId: "flock",
        kind: "sheep",
        quantity: 1,
        name: "Bramble",
      },
    ],
  ]);
  expect(quantityOf(world.state, "flock")).toBe(40);

  // Nothing is split that does not split, nor taken that is not there, nor made of nothing.
  expect(refused("amount.divide", { objectId: "anvils", quantity: 1 })).toEqual([
    "payload.objectId",
    "amount.rule@1",
  ]);
  expect(refused("amount.divide", { objectId: "flock", quantity: 41 })).toEqual([
    "payload.quantity",
    "amount.rule@1",
  ]);
  expect(
    refused(
      "amount.make",
      { actorId: "maker", recipeId: "fence", times: 9, fromObjectIds: ["stack"] },
      "maker",
    ),
  ).toEqual(["payload.fromObjectIds", "amount.rule@1"]);
  expect(
    refused("amount.settle", { objectId: "flock", kind: "sheep", change: "make", quantity: 9 }),
  ).toEqual(["attribution.effectiveActorId", "amount.declared-turn@1"]);

  // The journal alone gives the same world.
  expect(events.reduce(reduceWorldEvent, start)).toEqual(world.state);
});

/** Everyone sees whatever happens within a metre of them. */
const near = {
  policyVersion: "near@1",
  actors: ["beside", "beyond", "distant", "maker"],
  modality: "sight",
  modalities: {},
  policy: {
    version: 3,
    modalities: [{ modality: "sight", range: 1000 }],
    ...{ access: [], attention: [], occlusions: [], subscribers: [], viewers: [] },
  },
};

it("shows an amount given, divided, joined or made where it is, not beside whoever did it from another room", async () => {
  const at = (x: number) => ({ frameId: "zone", frameVersion: 1, coordinates: [String(x), "0"] });
  let world = await amountsWorld(
    [
      ["pile", "log", 20],
      ["heap", "log", 4],
      ["crate", "log", 1],
      ["larder", "food", 9],
      ["pantry", "food", 9],
      ["stack", "log", 9],
    ],
    ({ initialState }) => {
      const { entities } = initialState;
      const maker = entities.find(({ objectId }: Loose) => objectId === "maker");
      for (const objectId of ["beside", "beyond", "distant", "listener"])
        entities.push({ ...structuredClone(maker), objectId });
      for (const entity of entities) {
        const { objectId } = entity;
        const x = {
          beyond: 5000,
          distant: 9000,
          maker: 0,
          beside: 0,
          pantry: 0,
          stack: 0,
          listener: 0,
        }[objectId as string];
        entity.pose = { ...maker.pose, coordinates: at(x ?? 5000).coordinates };
        if (x !== 0) entity.spaceId = "yard";
        if (objectId === "listener") entity.spaceId = "porch";
      }
    },
  );
  /** Who perceives an act of the maker's, as what, and everything a rule of theirs may name in it. */
  const seenBy = (type: string, payload: Loose, policy = near) => {
    const before = world.state;
    const run = applyCommand(world, command(world, type, payload, "maker"));
    world = run.world;
    const kernelEvent = run.events[0]!;
    const source = { eventId: type, commandId: type, kernelEvent };
    const seen = worldPerceptions(before, [source], policy).map(({ draft }) => draft);
    return Object.fromEntries(
      perceivedRuleEvents(seen, (_, as) => kernelEventAbout(kernelEvent, as)).map(({ payload }) => [
        payload.characterId,
        [payload.eventType, ...payload.about],
      ]),
    );
  };
  const divided = seenBy("amount.divide", { objectId: "pile", quantity: 8 });
  const part = world.state.entities.find(({ made }) => made)!.objectId;
  expect(divided).toEqual({ beyond: ["amount.divided", "pile", part] });
  expect(seenBy("amount.join", { fromObjectId: part, toObjectId: "heap" })).toEqual({
    beyond: ["amount.joined", "heap", part],
  });
  expect(seenBy("object.retire", { objectId: "crate", disposition: "discard" })).toEqual({
    beyond: ["object.retired", "crate"],
  });
  // Beside its doer, an act is about them too, and about each amount that units left or went to.
  const both = (...about: string[]) => ({ beside: about, maker: about });
  const apart = seenBy("amount.divide", { objectId: "stack", quantity: 3 });
  const three = world.state.entities.find(({ made }) => made)!.objectId;
  expect(apart).toEqual(both("amount.divided", "maker", "stack", three));
  const log = { fromObjectId: "stack", toObjectId: three, kind: "log", quantity: 1 };
  expect(seenBy("resource.transfer", log)).toEqual(both("resource.transferred", "stack", three));
  const join = { fromObjectId: three, toObjectId: "stack" };
  expect(seenBy("amount.join", join)).toEqual(both("amount.joined", "maker", "stack", three));
  const make = { actorId: "maker", recipeId: "fence", times: 1, fromObjectIds: ["stack"] };
  const made = seenBy("amount.make", make);
  const fence = world.state.entities.find(({ resource }) => resource?.kind === "fence")!.objectId;
  expect(made).toEqual(both("amount.made", "maker", fence, "stack"));
  // What passes to another room, or is eaten from one, is named only to those who took part.
  const units = { kind: "food", quantity: 2 };
  expect(
    seenBy("resource.transfer", { fromObjectId: "pantry", toObjectId: "larder", ...units }),
  ).toEqual(both("resource.transferred", "pantry"));
  expect(seenBy("resource.consume", { objectId: "larder", consumerId: "maker", ...units })).toEqual(
    { beside: ["resource.consumed", "maker"], maker: ["resource.consumed", "maker", "larder"] },
  );
  // Nor does one next door know by its sound what is in a room it cannot hear.
  const policy = { ...near.policy, modalities: [{ modality: "sound", range: 1000 }] };
  const ear = { ...near, policy, actors: ["listener"], soundExits: { zone: ["porch"] } };
  const eat = (objectId: string, listener: string[]) => {
    const heard = { ...ear, modality: "sound", knownSounds: { listener } };
    return seenBy("resource.consume", { objectId, consumerId: "maker", ...units }, heard);
  };
  expect(eat("larder", ["larder"])).toEqual({ listener: ["resource.consumed"] });
  expect(eat("larder", ["larder", "maker"])).toEqual({ listener: ["resource.consumed", "maker"] });
  expect(eat("pantry", ["pantry", "maker"])).toEqual({ listener: ["resource.consumed", "pantry"] });
  // What someone carries is where they are, wherever it was picked up.
  const carried = applyCommand(
    world,
    command(world, "containment.put", { objectId: "heap", containerId: "distant" }),
  );
  world = carried.world;
  expect(seenBy("amount.divide", { objectId: "heap", quantity: 1 })).toEqual({
    distant: ["amount.divided", "heap", expect.any(String)],
  });
});

it("lets a group act as one, and always leaves one of it to act", async () => {
  let world = await amountsWorld([], ({ initialState }) => {
    const maker = initialState.entities.find(({ objectId }: Loose) => objectId === "maker");
    maker.resource = { kind: "sheep", quantity: 3 };
  });
  const lived = runChain(world, "group", BigInt(DAY));
  // The three decide once at each of the day's three decisions, as one actor would.
  expect(routineTracesOf(lived).map(({ simulationTime }) => simulationTime)).toEqual([
    0n,
    5000n,
    10_000n,
  ]);
  world = lived.world;
  for (const left of [2, 1]) {
    world = applyCommand(world, command(world, "amount.single", { objectId: "maker" })).world;
    expect(quantityOf(world.state, "maker")).toBe(left);
  }
  const last = executeWorldKernel(command(world, "amount.single", { objectId: "maker" }), {
    mode: "test",
  });
  expect(last).toMatchObject({ ok: false, error: { check: "amount.rule@1" } });
  expect(world.state.entities.flatMap(({ individual }) => individual?.name ?? [])).toEqual([
    "Bramble",
    "Clover",
  ]);
});

it("costs the same work and storage whatever the count", async () => {
  const sizes = [20, 20_000_000].map(async (count) => {
    const world = await amountsWorld([["flock", "sheep", count]]);
    const run = applyCommand(
      world,
      command(world, "amount.divide", { objectId: "flock", quantity: 7 }),
    );
    return {
      left: quantityOf(run.world.state, "flock"),
      things: run.world.state.entities.length,
      events: run.events.length,
      schedules: run.world.schedules.length,
    };
  });
  const [few, many] = await Promise.all(sizes);
  expect(few).toEqual({ left: 13, things: 3, events: 1, schedules: few!.schedules });
  expect(many).toEqual({ ...few, left: 19_999_993 });

  // Nobody fills the world by dividing on and on.
  const parts = Array.from({ length: MADE_AMOUNTS_MAX }, (_, at) => [`part-${at}`, "log", 1]);
  const full = await amountsWorld([["woodpile", "log", 9], ...(parts as unknown as Heap[])]);
  const divide = command(full, "amount.divide", { objectId: "woodpile", quantity: 1 });
  expect(executeWorldKernel(divide, { mode: "test" })).toMatchObject({
    ok: false,
    error: { path: "payload.objectId", check: "amount.rule@1" },
  });
});

it("keeps an emptied thing of the pack, though it is named as a made one is", async () => {
  const world = await amountsWorld([["amount.pantry", "food", 1]]);
  const eat = { objectId: "amount.pantry", kind: "food", quantity: 1 };
  const eaten = applyCommand(world, command(world, "resource.consume", eat)).world.state;
  expect(quantityOf(eaten, "amount.pantry")).toBe(0);
});

it("conserves a kind whatever its name", async () => {
  const world = await amountsWorld([["robots", "constructor", 9]]);
  const divide = command(world, "amount.divide", { objectId: "robots", quantity: 4 });
  expect(quantityOf(applyCommand(world, divide).world.state, "robots")).toBe(5);
});

it("makes nothing for less than its recipe takes, however large the numbers", async () => {
  const half = 4_503_599_627_370_496;
  const heaps = ["left", "right"].map((id) => [id, "log", half] as const);
  const world = await amountsWorld(heaps, ({ pack }) => {
    pack.policy.amounts.recipes[0].uses[0].quantity = 3_002_399_751_580_331;
  });
  // Three times the logs is one more than the two heaps hold, and than a number can say.
  const make = { actorId: "maker", recipeId: "fence", times: 3, fromObjectIds: ["left", "right"] };
  expect(
    executeWorldKernel(command(world, "amount.make", make, "maker"), { mode: "test" }),
  ).toMatchObject({ ok: false, error: { path: "payload.times", check: "amount.rule@1" } });
});

it("tells how many died when a group dies", async () => {
  const sample = lifecycleSample({
    ...SURE_SPEC,
    lifecycle: { ...SURE_SPEC.lifecycle, conceptionChance: 0 },
  });
  sample.pack.policy.amounts = {
    schemaVersion: 1,
    kinds: [kind("sheep", "sheep", { archetypeId: sample.pack.archetypes[0] })],
  };
  sample.initialState.entities[0].resource = { kind: "sheep", quantity: 40 };
  const start = await lifeWorldFromSample(sample);
  const { events, world } = lifeChain(start, "flock", 11_000n);
  expect(eventsOf(events, "lifecycle.died").map(({ payload }) => payload)).toEqual([
    expect.objectContaining({ cause: "lifespan", lost: { kind: "sheep", quantity: 40 } }),
  ]);
  expect(world.state.entities[0]).toMatchObject({
    lifecycle: { status: "dead" },
    resource: { kind: "sheep", quantity: 0 },
  });
  expect(events.reduce(reduceWorldEvent, start.state)).toEqual(world.state);
});

it("settles a month of declared rules in one go as it is lived, each change with its cause", async () => {
  const turn = (id: string, firstAtMs: number, payload: Loose) => ({
    id,
    principalId: `${id}-principal`,
    firstAtMs: String(firstAtMs),
    periodMs: String(DAY),
    command: { type: "amount.settle", payload: { schemaVersion: 1, ...payload } },
  });
  const month = () =>
    amountsWorld(
      [
        ["field", "sheaf", 0],
        ["regiment", "soldier", 200],
        ["stores", "food", 5000],
        ["woodpile", "log", 80],
      ],
      ({ pack, initialState }) => {
        initialState.entities = initialState.entities.filter(
          ({ objectId }: Loose) => objectId !== "maker",
        );
        pack.policy.processes = [
          turn("yield", 5000, { objectId: "field", kind: "sheaf", change: "make", quantity: 4 }),
          turn("upkeep", 3000, {
            objectId: "stores",
            kind: "food",
            change: "use",
            quantity: 1,
            perObjectId: "regiment",
          }),
          turn("night-fire", 1000, {
            objectId: "woodpile",
            kind: "log",
            change: "use",
            quantity: 6,
            when: { phases: ["night"], temperatures: ["cold"] },
          }),
        ];
        initialState.processes = pack.policy.processes.map((process: Loose) => ({
          processId: process.id,
          nextAt: process.firstAtMs,
        }));
      },
    );
  const world = await month();
  const end = BigInt(30 * DAY);
  const settled = runChain(world, "month", end);
  const lived = runLive(world, "month", end, 2500n);
  const caused = (events: readonly WorldSemanticEvent[]) =>
    events
      .filter(({ type }) => type === "amount.settled")
      .map(({ simulationTime, attribution, payload }) => [
        simulationTime,
        attribution.effectiveActorId,
        payload,
      ]);
  expect(caused(lived.events)).toEqual(caused(settled.events));
  expect(materialState(lived.world.state)).toEqual(materialState(settled.world.state));
  // 30 harvests of 4; 200 rations a day for 25 days, then none; 13 of the 15 cold nights' fires.
  expect(totals(settled.world.state)).toEqual({ sheaf: 120, soldier: 200, food: 0, log: 0 });
  const by = (process: string) =>
    caused(settled.events)
      .filter(([, actor]) => actor === `process:${process}`)
      .map(([time, , payload]) => [time, (payload as Loose).quantity, (payload as Loose).short]);
  expect(by("yield")).toHaveLength(30);
  expect(by("upkeep").slice(24, 26)).toEqual([
    [243_000n, 200, 0],
    [253_000n, 0, 200],
  ]);
  expect(by("night-fire").slice(0, 2)).toEqual([
    [1000n, 6, 0],
    [21_000n, 6, 0],
  ]);
  expect(by("night-fire").slice(13)).toEqual([
    [261_000n, 2, 4],
    [281_000n, 0, 6],
  ]);

  // A sheaf nobody's rule made is refused by the world's own books.
  const forged = createWorldState({
    ...settled.world.state,
    entities: settled.world.state.entities.map((entity) =>
      entity.objectId === "field"
        ? { ...entity, resource: { kind: "sheaf", quantity: 121 } }
        : entity,
    ),
  });
  expect(
    checkWorldInvariants(
      world.state,
      forged,
      settled.events,
      "world.advance",
      world.template.pack.pack.policy,
    ),
  ).toMatchObject({ code: "invariant-violated" });
});

it("rearms a low light on transfer and checks the full boundary payment against capacity", async () => {
  const lightNotices = { lowAt: 3, low: "Fading", out: "Dark" };
  const world = await amountsWorld(
    [
      ["stock", "log", 2],
      ["lamp", "log", 1],
      ["purse", "coin", 1],
    ],
    ({ pack, initialState }) => {
      for (const { objectId, containment, resource } of initialState.entities) {
        if (objectId === "lamp" || objectId === "purse") {
          containment.containerId = "maker";
          Object.assign(resource, { capacity: 3, lightNotices, lowReported: true });
        }
      }
      pack.policy.boundaryExchanges = [
        {
          id: "market",
          name: "The market",
          kind: "log",
          supply: 0,
          absorb: 5,
          actorIds: ["maker"],
          payment: { kind: "coin", perUnit: 2, purse: 10 },
        },
      ];
    },
  );
  const filled = applyCommand(
    world,
    command(world, "resource.transfer", {
      fromObjectId: "stock",
      toObjectId: "lamp",
      kind: "log",
      quantity: 1,
    }),
  ).world;
  expect(filled.state.entities.find((e) => e.objectId === "lamp")!.resource).toEqual({
    kind: "log",
    quantity: 2,
    capacity: 3,
    lightNotices,
  });
  const sell = (quantity: number) =>
    command(
      filled,
      "boundary.exchange",
      {
        boundaryId: "market",
        actorId: "maker",
        objectId: "lamp",
        direction: "export",
        kind: "log",
        quantity,
        paymentObjectId: "purse",
      },
      "maker",
    );
  expect(executeWorldKernel(sell(2), { mode: "test" })).toMatchObject({
    ok: false,
    error: { path: "payload.quantity", check: "boundary.exchange@1" },
  });
  const paid = applyCommand(filled, sell(1)).world;
  expect(paid.state.entities.find((e) => e.objectId === "purse")!.resource).toEqual({
    kind: "coin",
    quantity: 3,
    capacity: 3,
    lightNotices,
  });
});
