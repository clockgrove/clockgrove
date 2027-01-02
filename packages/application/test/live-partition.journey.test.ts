// test-tier: 0
// test-seconds: 6
// test-claim: an act on a partition its owner keeps live gives what the same act gives on the decoded partition, and a refused or thrown one leaves the live world as it was; so does a visitor's act between them, a strike that marks a thing included, whichever of them opens the world; an act on a place with sounds and shelters puts no whole state together, nor does a visitor's, nor an act that may not touch what a visitor holds, however many things are elsewhere
import { applyCommonsFact, createWorldState, parseSpatialRegion } from "@clockgrove/domain";
import {
  observeWholeWorldChecks,
  serializeNamedRandomState,
  visitorsOf,
  worldStateChecks,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { scenarioInput, scenarios } from "../../kernel/test/weather-needs.scenario.js";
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
const behavior = base.pack.pack;
const start = base.partition.state;
const frame = { frameId: "zone-ground", frameVersion: 1 };
const physics = {
  movable: true,
  mass: 320,
  material: "granite",
  shape: "sphere",
  breakable: false,
};
const den = start.entities.find(({ objectId }) => objectId === "den-mouth")!;
const birth = createWorldState({
  ...start,
  spatialRegions: [
    parseSpatialRegion({
      ...frame,
      regionId: "yard",
      version: 1,
      shape: { kind: "rectangle", min: [-10n, -10n], max: [10n, 10n] },
    }),
  ],
  entities: [
    ...start.entities.map((entity) => (entity === den ? { ...den, physics } : entity)),
    { ...den, objectId: "nailed-down", archetypeId: "reference.weather@1", physics },
  ],
} as never);
const scope = {
  ...FIXTURE_SCOPE,
  tenantId: start.tenantId,
  worldId: start.worldId,
  timelineId: start.timelineId,
  partitionId: start.partitionId,
  spaceId: den.spaceId,
};
const perception = {
  policyVersion: "yard.perception@1",
  actors: ["subject"],
  modality: "sight",
  modalities: {},
  policy: {
    version: 3,
    modalities: [{ modality: "sight", range: 20000 }],
    access: [],
    attention: [],
    occlusions: [],
    subscribers: [],
    viewers: [],
  },
};
const visitorPolicy = {
  spaces: [{ id: den.spaceId, exits: [] }],
  entities: [
    { id: "den-mouth", name: "Den" },
    { id: "nailed-down", name: "Board" },
  ],
  mobility: {
    archetypes: [
      { id: "reference.shelter", mobility: "space" },
      { id: "reference.weather", mobility: "anchored" },
    ],
  },
};

type Act = readonly [type: string, payload: object, later?: bigint | undefined];
const settle = (objectId: string, x: number, later?: bigint): Act => [
  "object.move_within_space",
  { schemaVersion: 1, objectId, pose: { ...frame, coordinates: [String(x), "1"] } },
  later,
];
const rain = (rainIntensity: number): Act => [
  "world.weather.set",
  { schemaVersion: 2, rainIntensity },
];
const advance = (hours: bigint): Act => [
  "world.advance",
  {
    schemaVersion: 1,
    targetTime: birth.simulationTime + hours * 3_600_000n,
    maxInputs: 1024,
    maxEvents: 1024,
  },
];

const say = (text: string, later?: bigint): Act => [
  "visitor.say",
  { schemaVersion: 1, text },
  later,
];
const visitor = { personaId: "caller", worldMembershipId: "caller-member" };
const person = { callerKind: "person", authentication: { method: "issuer-token" } };
const grants = ["runtime:world-command"];

/** `act` stepped on `document`, kept `live` or not, at a time `later` than the stored state's. */
async function step(
  id: string,
  [type, payload, later]: Act,
  document: LivePartition["document"],
  live?: LivePartition,
  /** The place's own visitor policy, and what its journal hands over beside the partition. */
  { policy = visitorPolicy, facts = {} }: { policy?: object; facts?: object } = {},
): Promise<WorldCommandAppend> {
  const { revision, simulationTime } = live?.head ?? document.state;
  const request = fixtureRequest(scope, id, []);
  const visits = type.startsWith("visitor.");
  let append!: WorldCommandAppend;
  await executeWorldCommand(
    {
      ...request,
      ...(later === undefined ? {} : { runAt: simulationTime + later }),
      ...(visits && {
        authorization: { ...request.authorization, ...person },
        authorityDecision: {
          ...request.authorityDecision,
          inputs: { ...request.authorityDecision.inputs, ...person, ...visitor, grants },
        },
      }),
      command: {
        ...request.command,
        schemaVersion: 1,
        type,
        payload,
        expected: { partitionRevision: revision },
        attribution: {
          ...request.command.attribution,
          principalId: scope.principalId,
          effectiveActorId: visits ? visitor.personaId : scope.principalId,
          ...(visits && visitor),
        },
      },
    } as never,
    {
      behavior: { behaviorFor: async () => behavior, visitorPolicyFor: async () => policy },
      perception: { policyFor: async () => perception },
      ...(visits && {
        visitors: {
          contentHash: behavior.contentHash,
          spaceDefinitions: [{ id: den.spaceId, frame }],
          policy: { spaces: [{ id: den.spaceId, exits: [] }], ...policy },
        },
      }),
      journal: {
        executeWorldCommand: async (_: unknown, run: WorldCommandStep) => {
          append = run({
            document,
            ...(live === undefined ? {} : { live }),
            schedules: [],
            coveredHeadSequence: 0n,
            revision,
            packContentHash: behavior.contentHash,
            ...(visits && { visitorAnchor: den.spaceId }),
            ...facts,
          });
          return { value: append.stableResult, events: [], projectionDelta: null };
        },
      },
    } as never,
  );
  return append;
}

it("steps the same acts to the same writes and perceptions, live or decoded", async () => {
  const randomState = serializeNamedRandomState(base.randomState);
  let document: LivePartition["document"] = {
    state: birth,
    schedules: base.schedules,
    randomState,
  };
  let stored = encodePartitionState(document);
  const live = new LivePartition(document);
  const outcomes: string[] = [];
  // Decisions are due at once, so a client act a second on has to wait for them.
  const early = settle("den-mouth", 9, 1_000n);
  await expect(step("early", early, document)).rejects.toThrow("work is pending");
  await expect(step("early", early, live.document, live)).rejects.toThrow("work is pending");
  live.settle(false);
  for (const [index, act] of [
    settle("den-mouth", 2),
    rain(4_000),
    settle("nailed-down", 4),
    advance(2n),
    settle("den-mouth", 3, 1_000n),
    settle("den-mouth", 500),
    settle("den-mouth", 5),
    advance(5n),
    advance(1n),
  ].entries()) {
    const plain = await step(`act-${index}`, act, document);
    const onLive = await step(`act-${index}`, act, live.document, live);
    const { state, rowChanges, perceiverSpaces, ...rest } = onLive;
    const { state: decoded, ...expected } = plain;
    expect(rest).toEqual(expected);
    outcomes.push(onLive.outcome);
    live.settle(onLive.outcome === "committed");
    if (decoded !== undefined) {
      expect({ ...state!, rows: state!.rows }).toEqual(decoded);
      expect(rowChanges).toEqual(stateRowChanges(stored.rows, decoded.rows));
      expect(perceiverSpaces).toEqual(new Map([["subject", den.spaceId]]));
      document = decodePartitionState(decoded);
      stored = decoded;
    }
    expect(encodePartitionState(live.document)).toEqual(stored);
  }
  // The nailed-down shelter, the spot outside the yard and the time already past are refused.
  expect(outcomes.flatMap((outcome, index) => (outcome === "rejected" ? [index] : []))).toEqual([
    2, 5, 8,
  ]);

  // An act the journal does not take is put back, whatever it had already changed.
  await step("dropped", settle("den-mouth", 7), live.document, live);
  live.settle(false);
  expect(encodePartitionState(live.document)).toEqual(stored);
});

it("steps a visitor's act on what live acts left, and stores no clock it only passed", async () => {
  let document: LivePartition["document"] = {
    state: birth,
    schedules: base.schedules,
    randomState: serializeNamedRandomState(base.randomState),
  };
  const live = new LivePartition(document);
  for (const [index, act] of [
    advance(2n),
    settle("den-mouth", 2),
    say("Is anyone here?"),
    settle("den-mouth", 3),
    say("I will wait a second.", 1_000n),
    settle("den-mouth", 4),
  ].entries()) {
    const plain = await step(`visit-${index}`, act, document);
    const { state, rowChanges, perceiverSpaces, ...rest } = await step(
      `visit-${index}`,
      act,
      live.document,
      live,
    );
    const { state: decoded, ...expected } = plain;
    expect(rest).toEqual(expected);
    expect(rest.outcome).toBe("committed");
    live.settle(true);
    expect({ ...state!, rows: state!.rows }).toEqual(decoded);
    // The words change none of the world's rows.
    if (act[0] === "visitor.say") expect(rowChanges).toEqual({ put: [], removed: [] });
    document = decodePartitionState(decoded!);
    expect(encodePartitionState(live.document)).toEqual(decoded);
  }
});

it("holds earned-time commands for a ballot closing in an otherwise quiet interval", async () => {
  const advanced = await step("prepare", advance(2n), {
    state: birth,
    schedules: base.schedules,
    randomState: serializeNamedRandomState(base.randomState),
  });
  const document = decodePartitionState(advanced.state!);
  const at = document.state.simulationTime;
  const commons = applyCommonsFact(undefined, {
    action: "propose",
    at: String(at),
    proposalId: "proposal-1",
    settingId: "course",
    optionId: "east",
    personaId: "ada",
    electorate: ["ada", "bo", "cy"],
    needed: 1,
    cooldownMs: 5000,
    closesAt: String(at + 500n),
  });
  const open = { ...document, state: createWorldState({ ...document.state, commons }) };
  const live = new LivePartition(open);
  expect((await step("before", say("Ready?", 499n), open)).outcome).toBe("committed");
  await expect(step("at-close", say("Now", 500n), open)).rejects.toThrow("work is pending");
  await expect(step("after", say("Later", 1000n), live.document, live)).rejects.toThrow(
    "work is pending",
  );
  live.settle(false);
  expect(live.head.simulationTime).toBe(at);
});

const uses = { targetUses: ["strike"], visitorUses: ["strike"], toolUses: ["strike"] };
const struck = {
  ...visitorPolicy,
  entities: visitorPolicy.entities.map((item) => ({ ...item, name: item.id, ...uses })),
};
const strike: Act = [
  "visitor.use",
  { schemaVersion: 1, toolId: "nailed-down", targetId: "den-mouth", use: "strike" },
];

it("opens the world for a visitor who acts first, and keeps the mark they leave", async () => {
  let document: LivePartition["document"] = {
    state: birth,
    schedules: base.schedules,
    randomState: serializeNamedRandomState(base.randomState),
  };
  const live = new LivePartition(document);
  const facts = { holdings: { possessions: [], presentPersonas: [] } };
  const checks: string[] = [];
  const stop = observeWholeWorldChecks((check) => checks.push(check));
  try {
    for (const [index, act] of [strike, strike, settle("nailed-down", 4), strike].entries()) {
      const id = `strike-${index}`;
      const plain = await step(id, act, document, undefined, { policy: struck, facts });
      const stored = encodePartitionState(document);
      const before = checks.length;
      const onLive = await step(id, act, live.document, live, { policy: struck, facts });
      // The first act opens the world and runs every check over it; no later one opens it again.
      expect(checks.slice(before).sort()).toEqual(
        index === 0 ? [...worldStateChecks()].sort() : [],
      );
      const { state, rowChanges, perceiverSpaces, ...rest } = onLive;
      const { state: decoded, ...expected } = plain;
      expect(rest).toEqual(expected);
      live.settle(rest.outcome === "committed");
      if (decoded === undefined) continue;
      expect({ ...state!, rows: state!.rows }).toEqual(decoded);
      expect(rowChanges).toEqual(stateRowChanges(stored.rows, decoded.rows));
      if (index === 0) expect(rowChanges!.put.map(({ key }) => key)).toEqual(["den-mouth"]);
      document = decodePartitionState(decoded);
      expect(encodePartitionState(live.document)).toEqual(decoded);
    }
  } finally {
    stop();
  }
  const den = document.state.entities.find(({ objectId }) => objectId === "den-mouth")!;
  expect(den.useCondition?.mark).toBeDefined();
  expect(document.state.revision).toBe(birth.revision + 3n);
  // A clock control changes nothing of the world, live or not yet: it stores no row.
  expect(new LivePartition(document).unchanged()).toEqual({
    state: encodePartitionState(document),
    rowChanges: { put: [], removed: [] },
  });
});

it("refuses a visitor who acts first on a world a check refuses", async () => {
  const strayed = {
    state: { ...birth, entities: birth.entities.map((e) => ({ ...e, spaceId: "" })) },
    schedules: base.schedules,
    randomState: serializeNamedRandomState(base.randomState),
  } as never;
  const refused = await step("stray", say("Hello?"), strayed, new LivePartition(strayed));
  expect(refused).toMatchObject({
    outcome: "rejected",
    events: [],
    stableResult: { refusal: { code: "invalid-input", path: "partition.state" } },
  });
});

it("settles sounds, the graph and where a thing was from the place an act touched", async () => {
  const stone = { ...den, objectId: "stone", archetypeId: "reference.weather@1", physics };
  const { shelter: _shelter, locationId: _location, ...plain } = stone as Record<string, unknown>;
  const [x, y] = den.pose.coordinates;
  const document = {
    state: createWorldState({
      ...birth,
      entities: [
        ...start.entities,
        { ...plain, pose: { ...den.pose, coordinates: [x! + 9n, y!] } },
      ],
    } as never),
    schedules: base.schedules,
    randomState: serializeNamedRandomState(base.randomState),
  };
  const live = new LivePartition(document);
  const policy = {
    entities: [{ id: "stone", name: "Stone" }],
    spaces: [{ id: den.spaceId, exits: [] }],
    standingSounds: [
      {
        id: "hum",
        entityId: "stone",
        radius: 1,
        description: "Humming.",
        stopped: "Silence.",
        returned: "It resumes.",
      },
    ],
  };
  const listener = { ...visitor, principalId: "someone", spaceId: den.spaceId };
  const under: Act = [
    "object.move_within_space",
    {
      schemaVersion: 1,
      objectId: "stone",
      pose: { ...frame, coordinates: [String(x), String(y)] },
    },
  ];
  const hand = { policy, facts: { visitorListeners: [listener] } };
  const plainAct = await step("under", under, document, undefined, hand);
  const onLive = await step("under", under, live.document, live, hand);
  expect(live.steps()!.materialized).toBe(0);
  const { state, rowChanges, perceiverSpaces, ...rest } = onLive;
  const { state: decoded, ...expected } = plainAct;
  expect(rest).toEqual(expected);
  expect(rest.events.map(({ type }) => type)).toContain("location.changed");
  expect(rest.graph!.ops.length).toBeGreaterThan(0);
  expect(rest.startingThings!.get("stone")!.pose.coordinates).toEqual([x! + 9n, y!]);
  live.settle(true);
  expect(encodePartitionState(live.document)).toEqual(decoded);
});

it("steps a visitor's hands, and what may not be taken from them, by the things there alone", async () => {
  const loose = { mobility: "world" };
  const stone = {
    objectId: "stone",
    archetypeId: "reference.weather@1",
    spaceId: den.spaceId,
    pose: { ...den.pose, coordinates: [den.pose.coordinates[0]! + 9n, den.pose.coordinates[1]!] },
    containment: { kind: "object", capacity: 1 },
    physics,
  };
  /** A pack describing the stone, the bag and `far` things elsewhere, each reading of one counted. */
  let inspected = 0;
  const describing = (far: number) => ({
    entities: [
      { id: "stone", name: "Stone" },
      { id: "bag", name: "Bag" },
      ...Array.from({ length: far }, (_, index) => ({
        name: "Far",
        get id() {
          inspected += 1;
          return `zz-${String(index).padStart(5, "0")}`;
        },
      })),
    ],
    spaces: [{ id: den.spaceId, exits: [] }],
    mobility: {
      archetypes: [{ id: "reference.weather", ...loose, container: { open: true } }],
      acceptsGifts: [],
      bindings: [
        {
          policyId: "carry",
          policyVersion: "1",
          scopeType: "world",
          scopeId: "world",
          rules: Object.fromEntries(
            ["pickup", "drop", "moveWithinSpace", "removeFromContainer"].map((rule) => [
              rule,
              "allow",
            ]),
          ),
        },
      ],
    },
  });
  const hand = (kind: string, containerId?: string): Act => [
    "visitor.mobility",
    {
      schemaVersion: 1,
      action: { kind, objectId: "stone", ...(containerId === undefined ? {} : { containerId }) },
    },
  ];
  const put: Act = ["containment.put", { schemaVersion: 1, objectId: "stone", containerId: "bag" }];
  const unpacked = hand("removeFromContainer", "bag");
  const nothing: readonly object[] = [];
  const held = [{ objectId: "stone", holder: { kind: "persona", personaId: visitor.personaId } }];
  const counted: unknown[] = [];
  for (const far of [16, 1_600]) {
    let document: LivePartition["document"] = {
      state: createWorldState({
        ...birth,
        entities: [
          ...start.entities,
          stone,
          { ...stone, objectId: "bag" },
          ...Array.from({ length: far }, (_, index) => ({
            ...stone,
            objectId: `zz-${String(index).padStart(5, "0")}`,
            spaceId: `far-${index % 4}`,
          })),
        ],
      } as never),
      schedules: base.schedules,
      randomState: serializeNamedRandomState(base.randomState),
    };
    const live = new LivePartition(document);
    const policy = describing(far);
    const steps: unknown[] = [];
    for (const [index, [act, possessions, outcome]] of (
      [
        [hand("pickup"), nothing, "committed"],
        [hand("pickup"), held, "rejected"],
        [put, held, "rejected"],
        [settle("den-mouth", 2), held, "rejected"],
        [hand("drop"), held, "committed"],
        [put, nothing, "committed"],
        [unpacked, nothing, "committed"],
      ] as const
    ).entries()) {
      const facts = { holdings: { possessions, presentPersonas: [] } };
      const plain = await step(`hand-${index}`, act, document, undefined, { policy, facts });
      const before = live.steps();
      inspected = 0;
      const { state, rowChanges, perceiverSpaces, ...rest } = await step(
        `hand-${index}`,
        act,
        // The live world's own state is not read: it would be put together.
        document,
        live,
        { policy, facts },
      );
      live.settle(rest.outcome === "committed");
      const { state: decoded, ...expected } = plain;
      expect(rest).toEqual(expected);
      expect(`${index} ${rest.outcome}`).toBe(`${index} ${outcome}`);
      const after = live.steps()!;
      expect(after.materialized).toBe(0);
      // The pack was indexed by the first act: no act reads what it says of the things elsewhere.
      expect(inspected).toBe(0);
      if (before) steps.push([after.reads - before.reads, after.hashed - before.hashed]);
      if (decoded === undefined) continue;
      expect(state!.stateHash).toBe(decoded.stateHash);
      // Who holds a thing, and where it stands, are its own row's to say.
      expect(rowChanges!.put.map(({ key }) => key)).toEqual(["stone"]);
      document = decodePartitionState(decoded);
      expect(live.visitors.held()).toEqual(visitorsOf(document.state).held());
    }
    counted.push(steps);
  }
  expect(counted[1]).toEqual(counted[0]);
});
