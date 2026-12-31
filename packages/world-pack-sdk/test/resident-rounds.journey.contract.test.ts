// test-tier: 0
// test-seconds: 0.1
// test-claim: Living rounds and decision menus bind to real exits and placed characters, with a usable decision fallback.
//   Residents named through trust or ownership must also be visible and safe from visitor use.
import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  decodeResource,
  encodeResource,
  NAMED_RANDOM_ALGORITHM,
  parseVisitorPolicy,
  validateWorldPack,
  type WorldPackPorts,
} from "../src/index.js";

const { residentRounds } = {
  residentRounds: [
    {
      actorId: "port.courier",
      startSpaceId: "port.hall",
      intervalMs: 30000,
      repeat: true,
      steps: [
        { kind: "take", objectId: "port.pin" },
        { kind: "go", exit: "outside" },
        { kind: "swap", objectId: "port.bell", leaveId: "port.pin" },
        { kind: "go", exit: "inside" },
        { kind: "drop", objectId: "port.bell" },
        { kind: "take", objectId: "port.letter" },
        { kind: "give", objectId: "port.letter", recipientId: "port.keeper" },
      ],
    },
  ],
};
const [round] = residentRounds;
const named = (id: string) => ({ id, name: id, description: "The " + id + "." });
const policy = {
  type: "clockgrove.visitor-policy",
  schemaVersion: 1,
  entrySpaceId: "port.hall",
  livingOnly: true,
  carrying: true,
  mobility: {
    archetypes: [{ id: "port.thing", mobility: "world" }],
    bindings: [
      {
        policyId: "walk",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "unit.route",
        rules: { pickup: "allow", drop: "allow", give: "allow", crossSpace: "allow" },
      },
    ],
    acceptsGifts: ["port.keeper"],
  },
  spaces: [
    { ...named("port.hall"), exits: [{ name: "outside", to: "port.pier" }] },
    { ...named("port.pier"), exits: [{ name: "inside", to: "port.hall" }] },
  ],
  entities: ["port.courier", "port.keeper", "port.pin", "port.bell", "port.letter", "port.box"].map(
    named,
  ),
  residentRounds,
};

const ports: WorldPackPorts = {
  canonicalBytes: encodeResource,
  commandCatalog: [],
  async sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
  },
};

async function pack(
  actorId: string,
  start: string,
  time = "play",
  extra: object = {},
  unplaced?: string,
  owner?: string,
) {
  const resources: Record<string, Uint8Array> = {};
  async function resource(id: string, value: unknown) {
    const path = id + ".json";
    const bytes = encodeResource(value);
    resources[path] = bytes;
    return { id, version: 1, path, sha256: await ports.sha256(bytes) };
  }
  const fixture = (path: string) =>
    decodeResource(
      readFileSync(new URL("../../../worlds/fixture/resources/" + path + ".json", import.meta.url)),
      path,
    );
  const type = "clockgrove.conversation-mode";
  const hall = fixture("spaces/hall") as object;
  function withOwner(objectId: string) {
    const behavior = fixture("policies/behavior") as { policy: { utility?: unknown } };
    // The fixture's utility rules refer to actors outside this pack.
    const { utility: _utility, ...base } = behavior.policy;
    return resource("unit.behavior", {
      ...behavior,
      policy: {
        ...base,
        ownership: {
          schemaVersion: 1,
          belongings: [{ objectId: "port.pin", owner: { kind: "character", objectId } }],
        },
      },
    });
  }
  const manifest = {
    schemaVersion: 2,
    id: "unit.route",
    version: "1.0.0",
    engineCompatibility: ">=1.0.0 <2.0.0",
    dependencies: [],
    components: [{ type, version: 1 }],
    traits: [],
    rules: [],
    capabilities: [],
    cognitiveSeeds: [],
    assets: [],
    seedCommands: [],
    migrations: [],
    expectedSeedProjectionHash: "0".repeat(64),
    randomStreams: [
      {
        name: "weather",
        algorithm: NAMED_RANDOM_ALGORITHM,
        algorithmVersion: 1,
        seed: "unit",
        state: [-1, 5, -6, 0],
        draws: 0,
      },
    ],
    policies: [
      await resource("unit.clock", { ...(fixture("policies/clock") as object), time }),
      await resource("unit.visitors", {
        ...policy,
        residentRounds: [{ ...round, actorId }],
        ...extra,
      }),
      ...(owner ? [await withOwner(owner)] : []),
    ],
    spaces: await Promise.all(policy.spaces.map(({ id }) => resource(id, { ...hall, id }))),
    archetypes: [
      await resource("port.person", {
        id: "port.person",
        version: 1,
        traits: [],
        components: { [type]: { type, version: 1, state: { mode: "interpreted" } } },
      }),
      await resource("port.thing", { id: "port.thing", version: 1, traits: [], components: {} }),
    ],
    actors: await Promise.all(
      policy.entities.map(({ id }) =>
        resource(id, {
          id,
          archetype: {
            id: id === "port.courier" || id === "port.keeper" ? "port.person" : "port.thing",
            version: 1,
          },
          traits: [],
          overrides: [],
          capabilities: [],
          ...(id === unplaced
            ? {}
            : {
                placement: {
                  space: {
                    id:
                      id === "port.courier"
                        ? start
                        : id === "port.bell"
                          ? "port.pier"
                          : "port.hall",
                    version: 1,
                  },
                  coordinates: [100n, 100n],
                },
              }),
        }),
      ),
    ),
  };
  return validateWorldPack({ manifest, resources, dependencyArtifacts: [] }, ports);
}

it("binds the documented walk and exchange to a placed resident", async () => {
  expect(parseVisitorPolicy(policy).residentRounds).toEqual(residentRounds);
  const doc = readFileSync(new URL("../docs/resident-rounds.md", import.meta.url), "utf8");
  expect(JSON.parse(doc.split("```json")[1]!.split("```")[0]!)).toEqual({ residentRounds });
  const valid = await pack("port.courier", "port.hall");
  expect(valid.ok || valid.error).toBe(true);
  for (const time of ["own", "either"]) {
    const result = await pack("port.courier", "port.hall", time);
    expect(result.ok || result.error).toBe(true);
  }
  for (const [actor, start, field] of [
    ["port.courier", "port.pier", "startSpaceId"],
    ["port.box", "port.hall", "actorId"],
  ] as const)
    expect(await pack(actor, start)).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_POLICY",
        path: expect.stringContaining(".residentRounds[0]." + field),
      },
    });
});

it("rejects impossible routes and ambiguous transfers at the offending field", () => {
  for (const [change, field] of [
    [{ intervalMs: 0 }, "intervalMs"],
    [{ steps: [] }, "steps"],
    [{ steps: [{ kind: "go", exit: "inside" }] }, "steps[0].exit"],
    [{ steps: [{ kind: "go", exit: "outside" }] }, "repeat"],
    [
      { steps: [{ kind: "swap", objectId: "port.bell", leaveId: "port.bell" }] },
      "steps[0].leaveId",
    ],
    [
      { steps: [{ kind: "give", objectId: "port.bell", recipientId: "port.pin" }] },
      "steps[0].recipientId",
    ],
    [{ steps: [{ kind: "take", objectId: "port.missing" }] }, "steps[0].objectId"],
  ] as const)
    expect(() =>
      parseVisitorPolicy({ ...policy, residentRounds: [{ ...round, ...change }] }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_POLICY",
        path: "visitorPolicy.residentRounds[0]." + field,
      }),
    );
});

it("validates resident decisions against the living pack and its local menu", async () => {
  const flee = { id: "flee", label: "Run outside", effect: { kind: "go", exit: "outside" } };
  const wait = { id: "wait", label: "Stay silent", effect: { kind: "quiet" } };
  const point = {
    id: "corner",
    actorId: "port.keeper",
    spaceId: "port.hall",
    when: { kind: "act", label: "Corner the keeper" },
    model: { alias: "resident", maxCostMicrousd: 500 },
    choices: [
      flee,
      { id: "bluff", label: "Bluff", effect: { kind: "say", line: "I have the key." } },
      wait,
    ],
    fallback: "wait",
  };
  const arrival = {
    id: "arrival",
    actorId: "port.courier",
    spaceId: "port.pier",
    when: { kind: "enter" },
    choices: [point.choices[1], wait],
    fallback: "bluff",
  };
  const residentDecisions = [point, arrival];
  expect(parseVisitorPolicy({ ...policy, residentDecisions }).residentDecisions).toEqual(
    residentDecisions,
  );
  const validate = (actorId: string, time = "play") =>
    pack("port.courier", "port.hall", time, {
      residentDecisions: [{ ...point, actorId }, arrival],
    });
  const valid = await validate("port.keeper");
  expect(valid.ok || valid.error).toBe(true);
  expect(await validate("port.box")).toMatchObject({
    ok: false,
    error: {
      code: "INVALID_POLICY",
      path: expect.stringContaining(".residentDecisions[0].actorId"),
    },
  });
  for (const time of ["own", "either"]) {
    const result = await validate("port.keeper", time);
    expect(result.ok || result.error).toBe(true);
  }
  for (const [change, field] of [
    [{ choices: [wait] }, "choices"],
    [{ choices: [wait, wait] }, "choices[1].id"],
    [{ fallback: "unknown" }, "fallback"],
    [{ fallback: "flee" }, "fallback"],
    [{ model: { alias: "resident", maxCostMicrousd: 0 } }, "model.maxCostMicrousd"],
    [{ spaceId: "port.pier" }, "choices[0].effect.exit"],
    [{ choices: [{ ...wait, effect: { kind: "invent" } }, flee] }, "choices[0].effect.kind"],
    [{ when: { kind: "turn" } }, "when.kind"],
  ] as const)
    expect(() =>
      parseVisitorPolicy({ ...policy, residentDecisions: [{ ...point, ...change }] }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_POLICY",
        path: "visitorPolicy.residentDecisions[0]." + field,
      }),
    );
  expect(() =>
    parseVisitorPolicy({ ...policy, residentDecisions: [arrival, { ...arrival, id: "again" }] }),
  ).toThrow(
    expect.objectContaining({
      code: "INVALID_POLICY",
      path: "visitorPolicy.residentDecisions[1].when",
    }),
  );
});

it("reads a strike with a declared tool on a resident round", () => {
  const steps = [{ kind: "strike", objectId: "port.pin" }];
  const rounds = [{ ...round, steps }];
  expect(() => parseVisitorPolicy({ ...policy, residentRounds: rounds })).toThrow(
    /strike requires/u,
  );
  expect(
    parseVisitorPolicy({
      ...policy,
      harm: true,
      playerNeeds: { harmSteps: { blow: 1500 } },
      residentRounds: rounds,
    }).residentRounds,
  ).toEqual(rounds);
});

it("requires resident harm permission to name a resident as a strike target", () => {
  const steps = [{ kind: "strike", objectId: "port.pin", targetId: "port.keeper" }];
  const residentRounds = [{ ...round, steps }];
  const read = (residents: boolean) =>
    parseVisitorPolicy({
      ...policy,
      harm: true,
      playerNeeds: { harmSteps: { blow: 1500, residents } },
      residentRounds,
    });
  expect(() => read(false)).toThrow(/permission/u);
  expect(read(true).residentRounds).toEqual(residentRounds);
});

function refusal(change: object, field: string) {
  expect(() => parseVisitorPolicy({ ...policy, ...change })).toThrow(
    expect.objectContaining({ code: "INVALID_POLICY", path: "visitorPolicy." + field }),
  );
}
const describeEntity = (id: string, fields: object) =>
  policy.entities.map((entity) => (entity.id === id ? { ...entity, ...fields } : entity));

it("protects required residents even when only another character names them", async () => {
  const keeper = "port.keeper";
  // Remove the handoff so the keeper has no round role.
  const check = (fields: object, owner = false, mobility = policy.mobility) =>
    pack(
      "port.courier",
      "port.hall",
      "play",
      {
        residentRounds: [
          {
            ...round,
            steps: round!.steps.filter(
              (step) => step.kind !== "give" && step.objectId !== "port.letter",
            ),
          },
        ],
        mobility,
        entities: describeEntity(keeper, fields).map((entity) =>
          entity.id === "port.courier" && !owner
            ? { ...entity, manner: { trusts: [{ resident: keeper, amount: 8000 }] } }
            : entity,
        ),
      },
      undefined,
      owner ? keeper : undefined,
    );
  expect(await check({})).toMatchObject({ ok: true });
  expect(await check({}, true)).toMatchObject({ ok: true });
  const path = "manifest.policies[1].entities[0].manner.trusts[0].resident";
  for (const [fields, reason] of [
    [{ discoverBy: "touch" }, "hidden by discoverBy"],
    [{ group: "crowd" }, "hidden in a group"],
    [{ toolUses: ["strike"] }, "a tool"],
    [{ targetUses: ["strike"], visitorUses: ["strike"] }, "something a visitor uses"],
    [{ targetUses: ["consume"] }, "consumed"],
    [{ light: { flame: true, heat: true } }, "a light"],
    [{ media: { kind: "recording", transcript: "Words." } }, "media a visitor can carry"],
  ] as const)
    expect(await check(fields)).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_POLICY",
        path,
        message: "a resident cannot be " + reason,
      },
    });
  const world = policy.mobility.bindings[0]!;
  expect(
    await check({}, false, {
      ...policy.mobility,
      bindings: [world, { ...world, policyId: "carry", scopeType: "object", scopeId: keeper }],
    }),
  ).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path, message: "a resident cannot be portable" },
  });
  expect(await check({ group: "crowd" }, true)).toMatchObject({
    ok: false,
    error: {
      code: "INVALID_POLICY",
      path: "manifest.policies[1].entities[1].id",
      message: "a resident cannot be hidden in a group",
    },
  });
});

it("checks resident roles against visitor actions, movement and seeded mobility", async () => {
  for (const fields of [
    { light: { flame: true, heat: true } },
    { toolUses: ["strike"] },
    { targetUses: ["consume"] },
    { media: { kind: "recording", transcript: "Words." } },
    { discoverBy: "touch" },
    { group: "crowd" },
  ])
    refusal({ entities: describeEntity("port.courier", fields) }, "residentRounds[0].actorId");
  refusal(
    {
      residentDecisions: [
        {
          id: "leave",
          actorId: "port.courier",
          spaceId: "port.hall",
          when: { kind: "enter" },
          choices: [
            { id: "stay", label: "Stay", effect: { kind: "quiet" } },
            { id: "go", label: "Leave", effect: { kind: "go", exit: "outside" } },
          ],
          fallback: "stay",
        },
      ],
    },
    "residentDecisions[0].choices[1].effect.exit",
  );
  expect(await pack("port.courier", "port.hall", "play", {}, "port.keeper")).toMatchObject({
    ok: false,
    error: {
      code: "INVALID_POLICY",
      path: "manifest.policies[1].residentRounds[0].steps[6].recipientId",
    },
  });
  refusal(
    { entities: describeEntity("port.courier", { pursuitMs: 1000 }) },
    "entities[0].pursuitMs",
  );
  const turns = {
    acts: ["take"],
    pieces: ["port.box"],
    leaveOnExit: false,
    characters: [{ actorId: "port.box" }],
    phases: [{ id: "free", rule: "free" }],
  };
  const game = {
    id: "walk",
    name: "Walk",
    about: "Walk",
    players: { min: 1, max: 2 },
    start: { on: "world" },
    turns,
    endings: [
      {
        id: "end",
        name: "End",
        says: "Done.",
        how: "Wait.",
        result: "win",
        when: { is: "elapsed", ms: 1 },
      },
    ],
  };
  refusal({ games: [game] }, "games[0].turns.characters[0].actorId");
  const withPerson = (profile: object) => ({
    mobility: {
      ...policy.mobility,
      archetypes: [...policy.mobility.archetypes, { id: "port.person", ...profile }],
    },
  });
  expect(
    await pack("port.courier", "port.hall", "play", withPerson({ mobility: "world" })),
  ).toMatchObject({ ok: true });
  expect(
    await pack(
      "port.courier",
      "port.hall",
      "play",
      withPerson({ mobility: "anchored", container: { open: true } }),
    ),
  ).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path: "manifest.policies[1].residentRounds[0].actorId" },
  });
  // The pin has world mobility too, but nothing prevents a visitor from picking it up.
  expect(
    await pack("port.courier", "port.hall", "play", {
      entities: describeEntity("port.pin", { manner: { heeds: ["hold"] } }),
    }),
  ).toMatchObject({
    ok: false,
    error: {
      code: "INVALID_POLICY",
      path: "manifest.policies[1].entities[2].manner",
      message: [
        "manifest.policies[1].entities[2].manner: a resident cannot be portable",
        "manifest.policies[1].residentRounds[0].steps[0].objectId: expected a carryable thing",
        "manifest.policies[1].residentRounds[0].steps[2].leaveId: expected a carryable thing",
      ].join("\n"),
    },
  });
});

it("checks object roles for required lights, promises, trades and retrieval", async () => {
  const spaces = [
    {
      ...policy.spaces[0],
      exits: [
        {
          name: "outside",
          to: "port.pier",
          requires: { state: "burning", entityId: "port.pin", reason: "Bring light." },
        },
      ],
    },
    policy.spaces[1],
  ];
  const light = describeEntity("port.pin", {
    light: { flame: true, heat: true },
    toolUses: ["strike"],
  });
  refusal({ spaces }, "spaces[0].exits[0].requires.entityId");
  expect(parseVisitorPolicy({ ...policy, spaces, entities: light }).spaces).toEqual(spaces);
  const promise = { want: "port.pin", ask: "A pin?", kept: "Thanks." };
  refusal(
    { entities: describeEntity("port.keeper", { manner: { promise, keeps: ["port.pin"] } }) },
    "residentRounds[0].steps[0].objectId",
  );
  const check = async (extra: object, field: string, unplaced?: string) =>
    expect(await pack("port.courier", "port.hall", "play", extra, unplaced)).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: "manifest.policies[1]." + field },
    });
  await check(
    {
      entities: describeEntity("port.keeper", {
        manner: { promise: { ...promise, want: "port.courier" } },
      }),
    },
    "entities[1].manner.promise.want",
  );
  const game = {
    id: "home",
    name: "Home",
    about: "Bring it home.",
    players: { min: 1, max: 2 },
    start: { on: "world" },
    endings: [
      {
        id: "end",
        name: "End",
        says: "Done.",
        how: "Carry it.",
        result: "win",
        when: {
          is: "all",
          of: [
            { is: "player-in", space: "port.hall" },
            { is: "player-holds", thing: "port.keeper" },
          ],
        },
      },
    ],
  };
  await check({ games: [game] }, "games[0].endings[0].when.of[1].thing");
  const retrieval = {
    ...game,
    endings: [{ ...game.endings[0], when: { is: "player-holds", thing: "port.box" } }],
  };
  await check(
    {
      games: [retrieval],
      entities: describeEntity("port.keeper", {
        manner: { promise: { ...promise, want: "port.box" }, keeps: ["port.box"] },
      }),
    },
    "games[0].endings[0].when.thing",
  );
  await check({ games: [retrieval] }, "games[0].endings[0].when.thing", "port.box");
  await check({}, "residentRounds[0].steps[2].objectId", "port.bell");
  await check({ spaces, entities: light }, "spaces[0].exits[0].requires.entityId", "port.pin");
  expect((await pack("port.courier", "port.hall", "play", { games: [retrieval] })).ok).toBe(true);
  refusal(
    {
      residentRounds: [
        { ...round, steps: [{ kind: "swap", objectId: "port.pin", leaveId: "port.keeper" }] },
      ],
      entities: describeEntity("port.keeper", { manner: { promise } }),
    },
    "residentRounds[0].steps[0].leaveId",
  );
});

it("refuses a self-loop at the step taking it, even after changing rooms", () => {
  refusal(
    {
      spaces: [
        policy.spaces[0],
        { ...policy.spaces[1], exits: [{ name: "around", to: "port.pier" }] },
      ],
      residentRounds: [
        {
          ...round,
          repeat: false,
          steps: [
            { kind: "go", exit: "outside" },
            { kind: "go", exit: "around" },
          ],
        },
      ],
    },
    "residentRounds[0].steps[1].exit",
  );
});

it("checks refill object roles against the expedition's actual fuel processes and danger spaces", async () => {
  const root = join(import.meta.dirname, "../../simulator/test/fixtures/expedition");
  const cwd = join(root, "resources");
  const resources: Record<string, Uint8Array> = Object.fromEntries(
    globSync("**/*.json", { cwd }).map((file) => [file, readFileSync(join(cwd, file))]),
  );
  const manifest = decodeResource(readFileSync(join(root, "manifest.json")), "manifest.json") as {
    policies: { path: string; sha256: string }[];
  };
  const entry = manifest.policies[2]!;
  const visitor = decodeResource(resources[entry.path]!, entry.path) as object;
  async function danger(spaceId: string) {
    const dangers = [{ spaceId, warnings: [{ afterMs: 1, text: "Beware." }], fatalAfterMs: 2 }];
    const bytes = encodeResource({ ...visitor, playerNeeds: { dangers } });
    resources[entry.path] = bytes;
    entry.sha256 = await ports.sha256(bytes);
    return validateWorldPack({ manifest, resources, dependencyArtifacts: [] }, ports);
  }
  const valid = await danger("cave.gallery");
  expect(valid.ok || valid.error).toBe(true);
  expect(await danger("cave.seep")).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path: "manifest.policies[2].playerNeeds.dangers[0].spaceId" },
  });
});

it("accepts a learned round starting with an inspection", () => {
  const learned = [{ ...round, learnFromDrops: 3, steps: [{ kind: "inspect" }, ...round!.steps] }];
  expect(parseVisitorPolicy({ ...policy, residentRounds: learned }).residentRounds).toEqual(
    learned,
  );
  expect(() =>
    parseVisitorPolicy({ ...policy, residentRounds: [{ ...learned[0], learnFromDrops: 0 }] }),
  ).toThrow(/positive drop count/u);
});

it("reports together the conflicting fields in a game, round and placed cast", async () => {
  const game = {
    id: "home",
    name: "Home",
    about: "Return.",
    players: { min: 1, max: 2 },
    start: { on: "world" },
    score: {
      name: "Visits",
      points: [{ id: "home", when: { is: "player-in", space: "port.hall" } }],
      ranks: [
        { score: 2, title: "Guest" },
        { score: 3, title: "Host" },
      ],
    },
    hints: [{ point: "lost", nudge: "Near", pointer: "Here", answer: "Hall" }],
    endings: [
      {
        id: "end",
        name: "End",
        says: "Done.",
        how: "Return.",
        result: "win",
        when: { is: "score", atLeast: 4 },
      },
    ],
  };
  const result = await pack(
    "port.courier",
    "port.hall",
    "play",
    {
      workActs: ["stand", "join"],
      games: [
        game,
        {
          id: "away",
          name: "Away",
          about: "Away.",
          players: game.players,
          start: game.start,
          endings: [],
          hints: game.hints,
        },
      ],
      entities: describeEntity("port.courier", {
        light: { flame: true, heat: true },
        manner: {
          home: "port.missing",
          trusts: [
            { resident: "port.courier", amount: 1 },
            { resident: "port.keeper", amount: 1 },
          ],
        },
      }),
      spaces: [
        policy.spaces[0],
        { ...policy.spaces[1], exits: [{ name: "inside", to: "port.pier" }] },
      ],
    },
    "port.keeper",
  );
  if (result.ok) throw new Error("accepted contradictory pack");
  expect(result.error.code).toBe("INVALID_POLICY");
  const paths = result.error.message.split("\n").map((line) => line.split(": ")[0]);
  expect(result.error.path).toBe(paths[0]);
  expect(paths).toEqual(
    [
      "games[0].endings[0].when.atLeast",
      "games[0].score.ranks[0].score",
      "games[0].score.ranks[1].score",
      "games[0].hints[0].point",
      "games[1].endings",
      "games[1].hints[0].point",
      "residentRounds[0].steps[3].exit",
      "residentRounds[0].repeat",
      "entities[0].manner.home",
      "entities[0].manner.trusts[0].resident",
      "workActs[0]",
      "workActs[1]",
      "entities[0].manner.trusts[1].resident",
      "residentRounds[0].actorId",
      "entities[0].manner",
      "residentRounds[0].steps[6].recipientId",
    ].map((field) => "manifest.policies[1]." + field),
  );
});

it("reports together early policy errors and unreadable entries without a pack", () => {
  const entities = [null, null, { ...named("port.courier"), manner: { wants: ["unknown"] } }];
  try {
    parseVisitorPolicy({ ...policy, allowRestore: 1, entities });
    throw new Error("accepted malformed entries");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    expect(error.message.split("\n").map((line) => line.split(": ")[0])).toEqual(
      expect.arrayContaining([
        "visitorPolicy.allowRestore",
        "visitorPolicy.entities[0]",
        "visitorPolicy.entities[1]",
        "visitorPolicy.entities[2].manner.wants[0]",
      ]),
    );
  }
});
