import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import {
  decodeResource,
  describePerception,
  encodeResource,
  NAMED_RANDOM_ALGORITHM,
  parseVisitorPolicy,
  validateWorldPack,
  type WorldPackPorts,
} from "../src/index.js";

const ports: WorldPackPorts = {
  canonicalBytes: encodeResource,
  commandCatalog: [],
  async sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
  },
};

const hall = { id: "beacon.hall", name: "Hall", description: "An old lighthouse hall.", exits: [] };
const policy = {
  type: "clockgrove.visitor-policy",
  schemaVersion: 1,
  entrySpaceId: hall.id,
  spaces: [hall],
  entities: [],
};

async function source(value: unknown, withLarder = false, withBehavior = false) {
  const resources: Record<string, Uint8Array> = {};
  async function resource(id: string, path: string, version = 1, bytes?: Uint8Array) {
    const data =
      bytes ??
      (await readFile(new URL(`../../../worlds/fixture/resources/${path}`, import.meta.url)));
    resources[path] = data;
    return { id, version, path, sha256: await ports.sha256(data) };
  }
  return {
    manifest: {
      schemaVersion: 2,
      id: "unit.visitors",
      version: "1.0.0",
      engineCompatibility: ">=1.0.0 <2.0.0",
      dependencies: [],
      components: [],
      archetypes: withLarder
        ? [
            await resource(
              "beacon.larder-kind",
              "larder.json",
              1,
              encodeResource({
                id: "beacon.larder-kind",
                version: 1,
                traits: [],
                components: {},
              }),
            ),
          ]
        : [],
      traits: [],
      actors: withLarder ? [await resource("beacon.larder", "actors/larder.json")] : [],
      spaces: [await resource(hall.id, "spaces/hall.json")],
      rules: [],
      capabilities: [],
      policies: [
        await resource("unit.visitors", "visitors.json", 1, encodeResource(value)),
        await resource("unit.clock", "policies/clock.json"),
        ...(withBehavior ? [await resource("unit.behavior", "policies/behavior.json")] : []),
      ],
      cognitiveSeeds: [],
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
      assets: [],
      seedCommands: [],
      migrations: [],
      expectedSeedProjectionHash: "0".repeat(64),
    },
    resources,
    dependencyArtifacts: [],
  };
}

it("validates living waters against the clock, place, fastening and stair", async () => {
  const body = {
    spaceId: hall.id,
    levels: ["Dry floor.", "Water laps at the stair.", "The stair is under water."],
    level: 1,
    deepAt: 2,
    every: 3,
    driver: "rain",
  };
  const wet = { ...policy, waters: [body] };
  const pack = await source(wet, false, true);
  expect((await validateWorldPack(pack, ports)).ok).toBe(true);
  expect(await validateWorldPack(await source(wet), ports)).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path: "manifest.policies[0].waters" },
  });
  const facts = [{ subject: hall.id, fact: "water", status: "sealed", value: "deep" }];
  expect(
    await validateWorldPack({ ...pack, manifest: { ...pack.manifest, facts } }, ports),
  ).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path: "manifest.policies[0].waters[0].spaceId" },
  });
  const mill = {
    ...policy,
    spaces: [
      { ...hall, exits: [{ name: "up", to: "loft" }] },
      { id: "loft", name: "Loft", description: "A dry loft.", exits: [] },
    ],
    fastenings: [
      { id: "sluice", kind: "latch", on: { spaceId: hall.id, exit: "up" }, withstands: 5 },
    ],
  };
  const stair = { exit: "up", above: 1 };
  for (const driver of ["rise", "fall", "rain", { fasteningId: "sluice" }]) {
    const waters = [{ ...body, driver, closes: [stair] }];
    expect(parseVisitorPolicy({ ...mill, waters }).waters).toStrictEqual(waters);
  }
  for (const [change, field] of [
    [{ spaceId: "missing" }, "spaceId"],
    [{ levels: ["Dry."] }, "levels"],
    [{ level: 3 }, "level"],
    [{ deepAt: 0 }, "deepAt"],
    [{ every: 1.5 }, "every"],
    [{ every: 0 }, "every"],
    [{ driver: { fasteningId: "missing" } }, "driver.fasteningId"],
    [{ closes: [{ ...stair, above: 2 }] }, "closes[0].above"],
    [{ closes: [{ ...stair, exit: "down" }] }, "closes[0].exit"],
    [{ closes: [stair, stair] }, "closes[1].exit"],
  ] as const) {
    expect(() => parseVisitorPolicy({ ...mill, waters: [{ ...body, ...change }] })).toThrow(
      expect.objectContaining({ code: "INVALID_POLICY", path: `visitorPolicy.waters[0].${field}` }),
    );
  }
  expect(() => parseVisitorPolicy({ ...mill, waters: [body, body] })).toThrow(
    expect.objectContaining({ code: "INVALID_POLICY", path: "visitorPolicy.waters[1].spaceId" }),
  );
});

it.each([
  ["a fastened way", ".fastenings[0].on", "up", {}],
  [
    "a way that water closes",
    ".waters[0].closes[0].exit",
    undefined,
    { driver: "rain", closes: [{ exit: "up", above: 0 }] },
  ],
  [
    "a latch that drives water",
    ".waters[0].driver.fasteningId",
    "in",
    { spaceId: "beacon.loft", driver: { fasteningId: "hatch" } },
  ],
] as const)("refuses %s between two places of a divided world", async (_, field, exit, water) => {
  const gauge = { levels: ["Dry.", "Damp.", "Deep."], level: 0, deepAt: 2, every: 1 };
  const pack = await source(
    {
      ...policy,
      spaces: [
        {
          ...hall,
          exits: [
            { name: "up", to: "beacon.loft" },
            { name: "in", to: hall.id },
          ],
        },
        { id: "beacon.loft", name: "Loft", description: "A dry loft.", exits: [] },
      ],
      ...(exit && {
        fastenings: [{ id: "hatch", kind: "latch", on: { spaceId: hall.id, exit }, withstands: 5 }],
      }),
      ...("driver" in water && { waters: [{ spaceId: hall.id, ...gauge, ...water }] }),
    },
    false,
    true,
  );
  const path = "policies/behavior.json";
  const behavior = decodeResource(pack.resources[path]!, path) as { policy: object };
  const loft = encodeResource({
    ...(decodeResource(pack.resources["spaces/hall.json"]!, "hall") as object),
    id: "beacon.loft",
  });
  const spaces = [
    ...pack.manifest.spaces,
    { id: "beacon.loft", version: 1, path: "spaces/loft.json", sha256: await ports.sha256(loft) },
  ];
  const validate = async (places: readonly (readonly string[])[]) => {
    const bytes = encodeResource({
      ...behavior,
      policy: {
        ...behavior.policy,
        places: places.map((spaces) => ({ placeId: spaces.join("+"), spaces })),
      },
    });
    const sha256 = await ports.sha256(bytes);
    const policies = pack.manifest.policies.map((item) =>
      item.path === path ? { ...item, sha256 } : item,
    );
    return validateWorldPack(
      {
        ...pack,
        manifest: { ...pack.manifest, spaces, policies },
        resources: { ...pack.resources, "spaces/loft.json": loft, [path]: bytes },
      },
      ports,
    );
  };
  const refusal = { code: "INVALID_POLICY", path: `manifest.policies[0]${field}` };
  expect(await validate([[hall.id], ["beacon.loft"]])).toMatchObject({ ok: false, error: refusal });
  expect(await validate([[hall.id, "beacon.loft"]])).not.toMatchObject({ error: refusal });
  expect(await validate([["beacon.loft"], [hall.id]])).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path: "manifest.policies[0].entrySpaceId" },
  });
});

it("rejects meal relief without a possible meal", async () => {
  const tiredness = { limit: 2, restMs: 10000, easeOnEat: true };
  const pack = await source(
    {
      ...policy,
      tiredness,
      playerNeeds: {},
      entities: [{ id: "beacon.larder", name: "Larder", description: "Food." }],
      mobility: {
        archetypes: [{ id: "beacon.larder-kind", mobility: "world" }],
        acceptsGifts: [],
        bindings: [
          {
            policyId: "public",
            policyVersion: "1",
            scopeType: "world",
            scopeId: "unit.visitors",
            rules: { pickup: "allow", moveWithinSpace: "allow" },
          },
        ],
      },
    },
    true,
    true,
  );
  const bytes = await readFile(
    new URL("../../../worlds/fixture/resources/archetypes/larder.json", import.meta.url),
  );
  pack.resources["larder.json"] = bytes;
  pack.manifest.archetypes[0]!.sha256 = await ports.sha256(bytes);
  const components = [{ type: "clockgrove.resource", version: 1 }];
  expect(
    await validateWorldPack({ ...pack, manifest: { ...pack.manifest, components } }, ports),
  ).toMatchObject({ ok: true });
  const anchored = encodeResource({
    ...policy,
    tiredness,
    playerNeeds: {},
    entities: [{ id: "beacon.larder", name: "Larder", description: "Food." }],
  });
  pack.resources["visitors.json"] = anchored;
  pack.manifest.policies[0]!.sha256 = await ports.sha256(anchored);
  expect(
    await validateWorldPack({ ...pack, manifest: { ...pack.manifest, components } }, ports),
  ).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path: "manifest.policies[0].tiredness.easeOnEat" },
  });
  for (const needs of [{}, { playerNeeds: {} }]) {
    expect(
      await validateWorldPack(await source({ ...policy, ...needs, tiredness }, false, true), ports),
    ).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: "manifest.policies[0].tiredness.easeOnEat" },
    });
  }
});

it("checks practice against timed acts and concrete actions including wait", async () => {
  const id = "beacon.larder";
  const check = async (act: string) =>
    validateWorldPack(
      await source(
        {
          ...policy,
          entities: [{ id, name: "Larder", description: "Food." }],
          knowHow: [
            {
              id: "care",
              name: "first aid",
              opens: [{ use: "open", targetId: id }],
              workedOutBy: { kind: "act", act },
            },
          ],
        },
        true,
      ),
      { ...ports, visitorActKinds: ["move", "care"] },
    );
  for (const act of ["move", "eat", "wait"]) expect((await check(act)).ok).toBe(true);
  expect(await check("waait")).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path: "manifest.policies[0].knowHow[0].workedOutBy.act" },
  });
});

it("leaves player needs absent even with resident wellbeing", async () => {
  expect(parseVisitorPolicy(policy)).toStrictEqual(policy);
  expect((await validateWorldPack(await source(policy, false, true), ports)).ok).toBe(true);
});

it("validates player needs against resident rules, clothing and know-how", async () => {
  const id = "beacon.larder";
  const valid = {
    ...policy,
    entities: [{ id, name: "Coat", description: "A wool coat." }],
    knowHow: [{ id: "care", name: "first aid", opens: [{ use: "open", targetId: id }] }],
    playerNeeds: { clothing: [id], diagnosis: "care" },
    bodies: [
      { id: "visitor" },
      { id: "mechanical", needs: ["water"], mendedBy: id },
      { id: "other", needs: [] },
    ],
  };
  expect(parseVisitorPolicy(valid)).toStrictEqual(valid);
  expect((await validateWorldPack(await source(valid, true, true), ports)).ok).toBe(true);
  expect(
    await validateWorldPack(await source({ ...policy, playerNeeds: {} }), ports),
  ).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path: "manifest.policies[0].playerNeeds" },
  });
  for (const fields of [
    { needs: ["water", "water"] },
    { needs: ["unknown"] },
    { mendedBy: "unknown" },
  ])
    expect(() => parseVisitorPolicy({ ...valid, bodies: [{ id: "visitor", ...fields }] })).toThrow(
      expect.objectContaining({ code: "INVALID_POLICY" }),
    );
  for (const [playerNeeds, suffix, code] of [
    [false, "", "INVALID_POLICY"],
    [{ clothing: ["unknown"] }, ".clothing[0]", "INVALID_POLICY"],
    [{ clothing: [id, id] }, ".clothing[1]", "INVALID_POLICY"],
    [{ diagnosis: "unknown" }, ".diagnosis", "INVALID_POLICY"],
    [{ consent: true }, ".consent", "UNKNOWN_FIELD"],
  ] as const)
    expect(() => parseVisitorPolicy({ ...valid, playerNeeds })).toThrow(
      expect.objectContaining({ code, path: `visitorPolicy.playerNeeds${suffix}` }),
    );
});

it("accepts a speech hint and refuses ambiguous, oversized or factual narrator fields", async () => {
  const voice = { id: "quiet", style: "Measured.", speechVoice: "alto" };
  const narrator = { defaultId: "quiet", voices: [voice] };
  expect(parseVisitorPolicy({ ...policy, narrator }).narrator).toEqual(narrator);
  for (const [change, field] of [
    [{ defaultId: "missing" }, "defaultId"],
    [{ voices: [voice, voice] }, "voices[1].id"],
    [{ voices: Array(17).fill(voice) }, "voices"],
    [{ voices: [{ ...voice, style: "x".repeat(241) }] }, "voices[0].style"],
    [{ voices: [{ ...voice, speechVoice: " " }] }, "voices[0].speechVoice"],
    [{ voices: [{ ...voice, events: [] }] }, "voices[0].events"],
  ] as const) {
    const pack = await source({ ...policy, narrator: { ...narrator, ...change } });
    expect(await validateWorldPack(pack, ports)).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: `manifest.policies[0].narrator.${field}` },
    });
  }
});

it("starts a game on a thing only for an event that refers to one", () => {
  const lamp = { id: "beacon.lamp", name: "Lamp", description: "A lamp." };
  const parse = (type: string) => {
    const ending = { id: "dark", name: "Dark", how: "The lamp goes.", says: "It is dark." };
    const game = {
      id: "watch",
      name: "Watch",
      about: "Keep the lamp.",
      players: { min: 1, max: 1 },
      start: { on: "event", type, thing: lamp.id },
      endings: [
        { ...ending, when: { is: "thing-state", thing: lamp.id, state: "gone" }, result: "loss" },
      ],
    };
    return parseVisitorPolicy({ ...policy, entities: [lamp], games: [game] }).games?.[0]?.start;
  };
  for (const type of ["containment.put", "visitor.mobility"])
    expect(parse(type)).toMatchObject({ type, thing: lamp.id });
  for (const type of ["weather.changed", "process.command-attempted", "ClockPolicyChanged"])
    expect(() => parse(type)).toThrow(`a "${type}" event refers to no thing`);
});

it("accepts a named gazette and refuses blank, oversized or extra gazette fields", async () => {
  const gazette = { name: "The Beacon Bell", masthead: "All the news the lamp can light." };
  expect(parseVisitorPolicy({ ...policy, gazette }).gazette).toEqual(gazette);
  for (const [change, field, code] of [
    [{ name: " " }, "name", "INVALID_POLICY"],
    [{ name: "x".repeat(81) }, "name", "INVALID_POLICY"],
    [{ masthead: "x".repeat(201) }, "masthead", "INVALID_POLICY"],
    [{ editor: "Ada" }, "editor", "UNKNOWN_FIELD"],
  ] as const) {
    const pack = await source({ ...policy, gazette: { ...gazette, ...change } });
    expect(await validateWorldPack(pack, ports)).toMatchObject({
      ok: false,
      error: { code, path: `manifest.policies[0].gazette.${field}` },
    });
  }
});

it("reports both spellings of conflicting visitor names", async () => {
  const room = { ...hall, name: "Old Hall" };
  const item = { id: "beacon.larder", name: "Old Hall", description: "A model." };
  const shared = { ...policy, spaces: [room], entities: [item] };
  expect((await validateWorldPack(await source(shared, true), ports)).ok).toBe(true);

  const first = "manifest.policies[0].spaces[0].name";
  for (const name of [
    "OLD HALL",
    "Old   Hall",
    " Old Hall",
    "a Old Hall",
    "An Old Hall",
    "the Old Hall",
    "Old\u200b Hall",
  ]) {
    const pack = await source({ ...shared, entities: [{ ...item, name }] }, true);
    const path = "manifest.policies[0].entities[0].name";
    expect(await validateWorldPack(pack, ports)).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_POLICY",
        path,
        message: `"${name}" at ${path} conflicts with "Old Hall" at ${first}`,
      },
    });
  }
  const grouped = await source({ ...shared, entities: [{ ...item, group: "the old hall" }] }, true);
  expect(await validateWorldPack(grouped, ports)).toMatchObject({
    ok: false,
    error: {
      code: "INVALID_POLICY",
      path: "manifest.policies[0].entities[0].group",
      message:
        '"the old hall" at manifest.policies[0].entities[0].group conflicts with "Old Hall" at manifest.policies[0].spaces[0].name',
    },
  });

  const exits = ["out", "OUT"].map((name) => ({ name, to: hall.id }));
  expect(() => parseVisitorPolicy({ ...policy, spaces: [{ ...room, exits }] })).toThrow(
    '"OUT" at visitorPolicy.spaces[0].exits[1].name conflicts with "out" at visitorPolicy.spaces[0].exits[0].name',
  );

  const pack = await source(shared, true, true);
  const entry = pack.manifest.policies[2]!;
  const behavior = decodeResource(pack.resources[entry.path]!, entry.path) as { policy: object };
  const kind = {
    kind: "sheep",
    one: "sheep",
    many: "sheep",
    description: "Woolly.",
    mass: 12000,
    splits: true,
    archetypeId: "beacon.larder-kind@1",
    names: ["Old hall"],
  };
  const bytes = encodeResource({
    ...behavior,
    policy: { ...behavior.policy, amounts: { schemaVersion: 1, kinds: [kind] } },
  });
  pack.resources[entry.path] = bytes;
  entry.sha256 = await ports.sha256(bytes);
  expect(await validateWorldPack(pack, ports)).toMatchObject({
    ok: false,
    error: {
      code: "INVALID_POLICY",
      path: "manifest.policies[2]#policy.amounts.kinds[0].names[0]",
      message:
        '"Old hall" at manifest.policies[2]#policy.amounts.kinds[0].names[0] conflicts with "Old Hall" at manifest.policies[0].spaces[0].name',
    },
  });
});

it("checks visitor routes, entry and descriptions against unambiguous pack identities", async () => {
  expect((await validateWorldPack(await source(policy), ports)).ok).toBe(true);
  const opening = "x".repeat(512);
  expect(parseVisitorPolicy({ ...policy, opening }).opening).toBe(opening);
  const exit = { name: "out", to: hall.id };
  for (const [change, field] of [
    [{ spaces: [{ ...hall, exits: [exit, exit] }] }, "spaces[0].exits[1].name"],
    [{ spaces: [{ ...hall, exits: [{ ...exit, to: "beacon.void" }] }] }, "spaces[0].exits[0].to"],
    [{ spaces: [{ ...hall, denyEntry: "Closed for repairs." }] }, "entrySpaceId"],
    [{ spaces: [hall, hall] }, "spaces[1].id"],
    [{ spaces: [{ ...hall, description: " " }] }, "spaces[0].description"],
    [{ opening: `${opening}x` }, "opening"],
    [
      { entities: [{ id: "beacon.ghost", name: "Ghost", description: "A shadow." }] },
      "entities[0].id",
    ],
  ] as const) {
    expect(await validateWorldPack(await source({ ...policy, ...change }), ports)).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: `manifest.policies[0].${field}` },
    });
  }
  for (const [collection, code, path] of [
    ["spaces", "INVALID_POLICY", "manifest.policies[0].spaces[0].id"],
    ["policies", "DUPLICATE_POLICY", "manifest.policies[2]"],
  ] as const) {
    const duplicate = await source(policy);
    const entries = duplicate.manifest[collection];
    const first = entries[0]!;
    entries.push({ ...first, version: 2, path: "other.json" });
    duplicate.resources["other.json"] = duplicate.resources[first.path]!;
    expect(await validateWorldPack(duplicate, ports)).toMatchObject({
      ok: false,
      error: { code, path },
    });
  }
});

it("binds darkness, return passages, protected identities and sounds to visitor spaces", async () => {
  const exit = { name: "out", to: hall.id, reverse: "in", lit: true };
  const room = { ...hall, dark: true, exits: [exit, { name: "in", to: hall.id }] };
  const item = {
    id: "beacon.larder",
    name: "Larder",
    description: "A cupboard.",
    light: { flame: true, heat: true },
    discoverBy: "touch",
    group: "cupboards",
  };
  const sound = {
    id: "hum",
    spaceId: hall.id,
    radius: 3,
    silentWhenBurningIn: [hall.id],
    description: "A hum.",
    stopped: "Silence.",
    returned: "The hum returns.",
  };
  const condition = {
    entityId: item.id,
    state: "found",
    actions: ["listen", "touch"],
    dark: true,
    soundId: sound.id,
    reason: "You need to follow the hum in darkness.",
  };
  const valid = {
    ...policy,
    spaces: [room],
    entities: [item],
    standingSounds: [sound],
    stateConditions: [condition],
  };
  expect((await validateWorldPack(await source(valid, true), ports)).ok).toBe(true);
  expect(parseVisitorPolicy(valid)).toEqual(valid);
  const { spaceId: _room, silentWhenBurningIn: _lights, ...base } = sound;
  const mobile = {
    ...base,
    entityId: item.id,
    silentWhenLit: true,
    fromByExit: { out: "from outside" },
  };
  const moving = { ...valid, standingSounds: [mobile] };
  expect((await validateWorldPack(await source(moving, true), ports)).ok).toBe(true);
  expect(parseVisitorPolicy(moving).standingSounds).toEqual([mobile]);
  const loft = { ...hall, id: "beacon.loft" };
  const adjacent = { ...room, lights: [loft.id], exits: [{ name: "up", to: loft.id }] };
  expect(parseVisitorPolicy({ ...valid, spaces: [adjacent, loft] }).spaces).toEqual([
    adjacent,
    loft,
  ]);
  for (const [change, field] of [
    [{ spaces: [{ ...room, lights: ["beacon.loft"] }] }, "spaces[0].lights[0]"],
    [{ spaces: [{ ...room, exits: [exit] }] }, "spaces[0].exits[0].reverse"],
    [
      { spaces: [{ ...room, exits: [...room.exits, { ...exit, name: "over" }] }] },
      "spaces[0].exits[2].reverse",
    ],
    [
      { spaces: [{ ...room, exits: [exit, { name: "in", to: hall.id, reverse: "over" }] }] },
      "spaces[0].exits[0].reverse",
    ],
    [{ entities: [{ ...item, light: 1 }] }, "entities[0].light"],
    [{ entities: [{ ...item, light: { flame: false, heat: 1 } }] }, "entities[0].light.heat"],
    [{ spaces: [{ ...room, darkWhen: [{ phase: "night" }] }] }, "spaces[0].darkWhen"],
    [
      { spaces: [{ ...hall, darkWhen: [{ thing: "beacon.ghost", state: "gone" }] }] },
      "spaces[0].darkWhen[0].thing",
    ],
    [{ entities: [{ ...item, discoverBy: "look" }] }, "entities[0].discoverBy"],
    [{ entities: [{ ...item, name: "visitor-group-0" }] }, "entities[0].name"],
    [
      { stateConditions: [{ ...condition, entityId: "beacon.ghost" }] },
      "stateConditions[0].entityId",
    ],
    [{ stateConditions: [{ ...condition, state: "lost" }] }, "stateConditions[0].state"],
    [
      { entities: [{ id: item.id, name: item.name, description: item.description }] },
      "stateConditions[0].state",
    ],
    [{ stateConditions: [{ ...condition, actions: ["look"] }] }, "stateConditions[0].actions[0]"],
    [{ stateConditions: [{ ...condition, actions: [] }] }, "stateConditions[0].actions"],
    [{ stateConditions: [{ ...condition, soundId: "hiss" }] }, "stateConditions[0].soundId"],
    [{ stateConditions: [{ ...condition, dark: 1 }] }, "stateConditions[0].dark"],
    [{ stateConditions: [{ ...condition, reason: "" }] }, "stateConditions[0].reason"],
    [{ stateConditions: [{ ...condition, reason: "a\0b" }] }, "stateConditions[0].reason"],
    [{ stateConditions: [{ ...condition, reason: "\ud800" }] }, "stateConditions[0].reason"],
    [{ stateConditions: [condition, condition] }, "stateConditions[1]"],
    [{ standingSounds: [base] }, "standingSounds[0]"],
    [{ standingSounds: [{ ...sound, entityId: item.id }] }, "standingSounds[0]"],
    [{ standingSounds: [{ ...mobile, entityId: "beacon.ghost" }] }, "standingSounds[0].entityId"],
    [{ standingSounds: [{ ...mobile, silentWhenLit: 1 }] }, "standingSounds[0].silentWhenLit"],
    [
      { standingSounds: [{ ...mobile, fromByExit: { up: "above" } }] },
      "standingSounds[0].fromByExit.up",
    ],
    [
      { standingSounds: [{ ...mobile, fromByExit: { out: "" } }] },
      "standingSounds[0].fromByExit.out",
    ],
    [{ standingSounds: [sound, sound] }, "standingSounds[1].id"],
    [{ standingSounds: [{ ...sound, radius: -1 }] }, "standingSounds[0].radius"],
    [{ standingSounds: [{ ...sound, spaceId: "beacon.loft" }] }, "standingSounds[0].spaceId"],
    [
      { standingSounds: [{ ...sound, silentWhenBurningIn: ["beacon.loft"] }] },
      "standingSounds[0].silentWhenBurningIn[0]",
    ],
  ] as const) {
    expect(
      await validateWorldPack(await source({ ...valid, ...change }, true), ports),
    ).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: `manifest.policies[0].${field}` },
    });
  }
});

it("validates tool and target uses separately from visitor permission", async () => {
  const entity = { id: "beacon.larder", name: "Larder", description: "A wooden cupboard." };
  const declaration = {
    ...entity,
    toolUses: ["strike", "consume"],
    targetUses: ["open", "pry"],
    visitorUses: ["open"],
  };
  const valid = { ...policy, entities: [declaration] };
  expect((await validateWorldPack(await source(valid, true), ports)).ok).toBe(true);
  expect(parseVisitorPolicy(valid).entities).toEqual([declaration]);
  for (const [change, field] of [
    [{ toolUses: ["kick"] }, "toolUses[0]"],
    [{ targetUses: [false] }, "targetUses[0]"],
    [{ toolUses: "strike" }, "toolUses"],
    [{ visitorUses: [] }, "visitorUses"],
    [{ targetUses: ["open", "open"] }, "targetUses[1]"],
    [{ visitorUses: ["strike"] }, "visitorUses[0]"],
    [{ targetUses: ["open"], visitorUses: ["pry"] }, "visitorUses[0]"],
  ] as const) {
    const invalid = { ...policy, entities: [{ ...entity, ...change }] };
    expect(await validateWorldPack(await source(invalid, true), ports)).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: `manifest.policies[0].entities[0].${field}` },
    });
  }
});

it("binds visitor mobility defaults and sparse restrictions to pack identities", async () => {
  const world = {
    policyId: "public",
    policyVersion: "1",
    scopeType: "world",
    scopeId: "unit.visitors",
    rules: { drop: "allow" },
  };
  const room = {
    policyId: "private",
    policyVersion: "3",
    scopeType: "space",
    scopeId: hall.id,
    rules: { drop: "deny" },
  };
  const mobility = { archetypes: [], acceptsGifts: [], bindings: [world, room] };
  expect((await validateWorldPack(await source({ ...policy, mobility }), ports)).ok).toBe(true);
  for (const [change, field] of [
    [{ bindings: [room] }, "bindings"],
    [{ bindings: [{ ...world, scopeId: "wrong.world" }] }, "bindings[0].scopeId"],
    [{ bindings: [world, room, room] }, "bindings[2].scopeId"],
    [{ bindings: [world, { ...room, scopeId: "other.room" }] }, "bindings[1].scopeId"],
    [{ bindings: [{ ...world, rules: { pickup: true } }] }, "bindings[0].rules.pickup"],
    [{ acceptsGifts: ["beacon.ghost"] }, "acceptsGifts[0]"],
    [{ archetypes: [{ id: "beacon.ghost", mobility: "world" }] }, "archetypes[0].id"],
    [{ archetypes: [{ id: "beacon.ghost", mobility: "portable" }] }, "archetypes[0].mobility"],
  ] as const) {
    expect(
      await validateWorldPack(
        await source({ ...policy, mobility: { ...mobility, ...change } }),
        ports,
      ),
    ).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: `manifest.policies[0].mobility.${field}` },
    });
  }
});

it("validates public event phrasing and describes only the permitted detail", async () => {
  const type = "containment.removed";
  const phrase = { type, text: "{actor} drops {target} in {space}. {targetDescription}" };
  const authored = { ...policy, eventPhrasing: [phrase] };
  expect((await validateWorldPack(await source(authored), ports)).ok).toBe(true);
  for (const text of ["{secret}", "{actor.name}", "{actor", "{{actor}}", " "]) {
    const invalid = await source({ ...policy, eventPhrasing: [{ type, text }] });
    expect(await validateWorldPack(invalid, ports)).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: "manifest.policies[0].eventPhrasing[0].text" },
    });
  }
  const installed = parseVisitorPolicy({
    ...authored,
    entities: [
      { id: "keeper", name: "Ari", description: "A keeper." },
      { id: "coin", name: "a coin", description: "It bears the mark {actor}." },
    ],
  });
  const event = {
    type,
    actorId: "keeper",
    targetId: "coin",
    spaceId: hall.id,
    modality: "sight",
    detailLevel: "full",
  } as const;
  expect(describePerception(installed, event)).toBe(
    "Ari drops a coin in Hall. It bears the mark {actor}.",
  );
  expect(describePerception(installed, { ...event, type: "object.created" })).toBe(
    "object.created: Ari, a coin.",
  );
  const oversized = parseVisitorPolicy({
    ...policy,
    entities: [
      ...installed.entities,
      { id: "large", name: "x".repeat(4096), description: "Large." },
    ],
  });
  const drop = { ...event, actorId: "coin", targetId: "large" };
  expect(describePerception(oversized, drop)).toBe("containment.removed: a coin, something.");
  expect(describePerception(oversized, { ...drop, type: "x".repeat(4095) })).toBe(
    "An event: a coin, something.",
  );
  expect(describePerception(oversized, { ...event, targetId: "large" })).toBe(
    "containment.removed: Ari, something.",
  );
  expect(describePerception(oversized, { ...event, actorId: "large" })).toBe(
    "containment.removed: Someone, a coin.",
  );
  const repeated = parseVisitorPolicy({
    ...installed,
    eventPhrasing: [{ type, text: "{targetDescription}".repeat(200) }],
  });
  expect(describePerception(repeated, event)).toBe("containment.removed: Ari, a coin.");
  expect(describePerception(undefined, event)).toBe("containment.removed: Someone, something.");
  expect(
    describePerception(installed, { ...event, modality: "sound", detailLevel: "reduced" }),
  ).toBe("You hear an indistinct noise.");
});

it("validates game awards, ranks and winning references in the installed visitor policy", async () => {
  const point = { id: "arrival", when: { kind: "moved", spaceId: hall.id } };
  const game = {
    points: [point, { id: "heard", when: { kind: "sensed", sense: "listen" }, value: 2 }],
    maximumScore: 3,
    ranks: [{ score: 3, title: "Guide" }],
    win: { points: ["arrival", "heard"] },
  };
  expect((await validateWorldPack(await source({ ...policy, game }), ports)).ok).toBe(true);
  for (const [bad, field] of [
    [{ points: [point, point] }, "points[1].id"],
    [{ points: [{ ...point, value: 0 }] }, "points[0].value"],
    [{ points: [{ ...point, value: -1 }] }, "points[0].value"],
    [{ points: [point], win: { points: ["missing"] } }, "win.points[0]"],
    [{ win: { kind: "moved", spaceId: "missing" } }, "win.spaceId"],
    [{ win: { kind: "pickup", objectId: "missing" } }, "win.objectId"],
    [
      { points: [{ id: "quiet", when: { kind: "sound-stopped", soundId: "missing" } }] },
      "points[0].when.soundId",
    ],
    [{ ...game, ranks: [...game.ranks, ...game.ranks] }, "ranks[1].score"],
  ] as const) {
    expect(await validateWorldPack(await source({ ...policy, game: bad }), ports)).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: `manifest.policies[0].game.${field}` },
    });
  }
});

it("validates hint policies and ties authored hints to declared game points", async () => {
  const points = [{ id: "heard", when: { kind: "sensed", sense: "listen" } }];
  const hint = { point: "heard", nudge: "Try.", pointer: "Hear?", answer: "Listen." };
  const validate = async (hints: object) =>
    validateWorldPack(await source({ ...policy, game: { points, hints } }), ports);
  const authored = { policy: "authored", points: [hint] };
  for (const hints of [
    authored,
    { policy: "off", offReason: "No." },
    { policy: "walkthrough", cost: 1, unseen: "Explore." },
  ]) {
    expect((await validate(hints)).ok).toBe(true);
  }
  for (const [hints, field] of [
    [{ ...authored, points: [{ ...hint, point: "missing" }] }, "points[0].point"],
    [{ ...authored, cost: -1 }, "cost"],
    [{ policy: "other" }, "policy"],
  ] as const) {
    expect(await validate(hints)).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: `manifest.policies[0].game.hints.${field}` },
    });
  }
});

it("reads a declared proper name or article and refuses a malformed declaration", () => {
  const lantern = { id: "lantern", name: "lantern", description: "Brass.", article: "a" };
  const rope = { id: "rope", name: "rope", description: "Frayed." };
  const parse = (space: object, entity: object) =>
    parseVisitorPolicy({ ...policy, spaces: [{ ...hall, ...space }], entities: [entity, rope] });
  const parsed = parse({ proper: true }, lantern);
  expect(parsed.spaces[0]).toMatchObject({ name: "Hall", proper: true });
  expect(parsed.entities[0]).toMatchObject({ name: "lantern", article: "a" });
  expect(parsed.entities[1]).not.toHaveProperty("proper");
  expect(parsed.entities[1]).not.toHaveProperty("article");
  expect(parse({}, lantern).spaces[0]).not.toHaveProperty("proper");
  for (const [space, entity, field] of [
    [{ proper: false }, lantern, "spaces[0].proper"],
    [{}, { ...lantern, article: " " }, "entities[0].article"],
    [{}, { ...lantern, article: " a" }, "entities[0].article"],
    [{}, { ...lantern, proper: true }, "entities[0].article"],
  ] as const) {
    expect(() => parse(space, entity)).toThrowError(
      expect.objectContaining({ code: "INVALID_POLICY", path: `visitorPolicy.${field}` }),
    );
  }
});

it("checks a crew voting on course, a guild with roles and a town with lots", async () => {
  const settings = [
    {
      kind: "choice",
      id: "course",
      name: "Course",
      initial: "mars",
      options: [
        { id: "mars", label: "Mars" },
        { id: "venus", label: "Venus" },
      ],
    },
  ];
  const crew = { settings, quorum: 3 };
  const vote = {
    action: "vote",
    signedIn: true,
    days: 3,
    withinMs: 4000,
    acts: { names: ["wait"], count: 2 },
  };
  const course = {
    ...crew,
    quorum: { share: 1, outOf: 4 },
    votingMs: 6000,
    cooldownMs: 9000,
    terms: [vote],
  };
  const check = async (commons: unknown, day = true) =>
    validateWorldPack(await source({ ...policy, commons }, false, day), {
      ...ports,
      visitorActKinds: ["move"],
    });
  expect((await check(course)).ok).toBe(true);
  expect(parseVisitorPolicy({ ...policy, commons: course }).commons).toMatchObject(course);
  for (const [commons, day, field] of [
    [course, false, "terms[0].days"],
    [
      { ...course, terms: [{ ...vote, acts: { names: ["warp"], count: 2 } }] },
      true,
      "terms[0].acts.names[0]",
    ],
    [{ ...course, quorum: { share: 5, outOf: 4 } }, true, "quorum.share"],
    [{ ...course, terms: [vote, vote] }, true, "terms[1]"],
    [{ ...course, votingMs: 0 }, true, "votingMs"],
    [{ ...course, terms: [{ ...vote, maxRooms: 2 }] }, true, "terms[0].maxRooms"],
  ] as const)
    expect(await check(commons, day)).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: `manifest.policies[0].commons.${field}` },
    });
  const guild = { residentRoles: ["weaver"] };
  for (const commons of [crew, guild]) {
    expect((await validateWorldPack(await source({ ...policy, commons }), ports)).ok).toBe(true);
    expect(parseVisitorPolicy({ ...policy, commons }).commons).toEqual({
      builderRoles: ["world-member"],
      residentRoles: ["world-member"],
      lots: [],
      claimable: [],
      recipes: [],
      materials: [],
      settings: [],
      quorum: 2,
      ...commons,
    });
  }
  const lot = { ...hall, id: "square", name: "Square", denyEntry: "Empty." };
  const town = { claimable: [hall.id], lots: [lot.id] };
  expect(
    parseVisitorPolicy({ ...policy, spaces: [hall, lot], commons: town }).commons,
  ).toMatchObject(town);
  const recipes = [
    {
      id: "rope",
      name: "Rope",
      description: "Twisted.",
      inputs: [{ material: "flax", quantity: 1 }],
    },
  ];
  for (const [commons, field, message] of [
    [{ settings }, "quorum", "settings need a voting quorum"],
    [{ lots: [lot.id] }, "claimable", "lots and claim rules need a claimable space"],
    [{ claims: { standing: "stays" } }, "claimable", "lots and claim rules need a claimable space"],
    [
      { recipes },
      "recipes[0].inputs[0].material",
      "declare flax in commons.materials before using it in a recipe",
    ],
  ] as const) {
    expect(() => parseVisitorPolicy({ ...policy, spaces: [hall, lot], commons })).toThrowError(
      expect.objectContaining({ path: `visitorPolicy.commons.${field}`, message }),
    );
  }
});

it("refuses opening hours on the entry space, where a fresh visitor joins", () => {
  const lot = {
    id: "beacon.lot",
    name: "lot",
    description: "Bare.",
    exits: [],
    denyEntry: "Bare.",
  };
  const hours = (spaceId: string) => ({
    builderRoles: ["builder"],
    residentRoles: ["resident"],
    claimable: [hall.id],
    lots: [lot.id],
    materials: [],
    recipes: [],
    settings: [
      {
        kind: "hours",
        id: "hours",
        name: "hours",
        spaceId,
        dayLengthMs: 10,
        options: [{ id: "day", label: "day", opensAtMs: 0, closesAtMs: 5 }],
        initial: "day",
        closedReason: "Shut.",
      },
    ],
    quorum: 2,
  });
  const parse = (commons: object, spaces: object[]) =>
    parseVisitorPolicy({ ...policy, spaces: [hall, lot, ...spaces], commons });
  const shop = { id: "beacon.shop", name: "Shop", description: "Shelves.", exits: [] };
  expect(parse(hours(shop.id), [shop]).commons?.settings[0]).toMatchObject({
    kind: "hours",
    spaceId: shop.id,
  });
  expect(() => parse(hours(hall.id), [])).toThrowError(
    expect.objectContaining({
      code: "INVALID_POLICY",
      path: "visitorPolicy.commons.settings[0].spaceId",
    }),
  );
});

it("binds cave guards and fixed decisions to the visitor map and distinct item roles", () => {
  const spaces = [
    {
      ...hall,
      exits: [
        { name: "down", to: "pit" },
        { name: "span", to: "pit" },
      ],
    },
    { ...hall, id: "pit", name: "Pit", exits: [{ name: "up", to: hall.id }] },
  ];
  const items = [
    { id: "lamp", weight: 1 },
    { id: "key", weight: 1 },
    { id: "fork", weight: 1, sound: "ring" },
    { id: "stone", weight: 3, sound: "hum" },
    { id: "pin", weight: 1 },
  ];
  const entities = [...items.map((item) => item.id), "gate", "tinker", "hermit"].map((id) => ({
    id,
    name: id,
    description: id,
    ...(id === "lamp" && { light: { flame: true, heat: true } }),
  }));
  const guards = [
    { from: hall.id, exit: "down", keyId: "key", refusal: "Bring the key." },
    {
      from: hall.id,
      exit: "span",
      maximumLoad: 2,
      refusal: "The rope is fraying. Drop something.",
    },
    {
      from: "pit",
      exit: "up",
      toolId: "key",
      targetId: "gate",
      refusal: "Turn the key in the gate.",
    },
  ];
  const tinker = {
    actorId: "tinker",
    fixed: "collect",
    route: [hall.id, "pit"],
    choir: "pit",
    trinkets: ["pin"],
  };
  const hermit = {
    actorId: "hermit",
    fixed: "request-fork",
    forkId: "fork",
    request: "Find my fork.",
    clue: "Go down.",
  };
  const cave = {
    goal: "Bring back the stone.",
    lightId: "lamp",
    items,
    treasures: ["stone"],
    guards,
    decisions: { tinker, hermit },
  };
  const parse = (game: unknown) => parseVisitorPolicy({ ...policy, spaces, entities, game });
  expect(parse({ cave }).game).toEqual({ cave });
  expect(() => parse({ cave, expedition: {} })).toThrowError(
    expect.objectContaining({ code: "UNKNOWN_FIELD", path: "visitorPolicy.game.expedition" }),
  );
  for (const [change, field] of [
    [{ items: [...items, { id: "key", weight: 2 }] }, "items[5].id"],
    [{ items: [{ id: "key", weight: 0 }] }, "items[0].weight"],
    [{ treasures: ["pin"] }, "treasures[0]"],
    [{ guards: [{ ...guards[0], exit: "up" }] }, "guards[0].exit"],
    [{ guards: [{ ...guards[2], targetId: "hermit" }] }, "guards[0].targetId"],
    [
      { decisions: { hermit, tinker: { ...tinker, route: [hall.id, "pit", "pit"] } } },
      "decisions.tinker.route[1]",
    ],
    [
      { decisions: { hermit, tinker: { ...tinker, trinkets: ["stone"] } } },
      "decisions.tinker.trinkets[0]",
    ],
    [{ decisions: { hermit: { ...hermit, fixed: "speak" }, tinker } }, "decisions.hermit.fixed"],
  ] as const) {
    expect(() => parse({ cave: { ...cave, ...change } })).toThrowError(
      expect.objectContaining({ code: "INVALID_POLICY", path: `visitorPolicy.game.cave.${field}` }),
    );
  }
});

it("declares player starts by choice, join order or a declared world stream", async () => {
  const first = {
    id: "one",
    place: hall.id,
    held: ["rope"],
    amounts: [{ thing: "purse", quantity: 3 }],
    knowHow: ["knot"],
    beliefs: ["The boat returns at dusk."],
    holding: { id: "keeper", name: "Keeper", description: "Keep the key safe." },
  };
  const late = { reserved: [{ id: "three", beliefs: ["The boat is gone."] }] };
  const starts = {
    allocation: { by: "seeded", stream: "weather" },
    initial: [first, { id: "two" }],
    late,
  };
  const game = {
    id: "cross",
    name: "Cross",
    about: "Reach the hall.",
    players: { min: 2, max: 3 },
    start: { on: "players" },
    endings: [
      {
        id: "home",
        name: "Home",
        how: "Enter the hall.",
        says: "Home.",
        when: { is: "player-in", space: hall.id },
        result: "win",
      },
    ],
  };
  const read = (change: object) =>
    parseVisitorPolicy({
      ...policy,
      spaces: [hall, { ...hall, id: "closed", denyEntry: "Locked." }],
      entities: ["purse", "rope"].map((id) => ({ id, name: id, description: id })),
      knowHow: [{ id: "knot", name: "tie a knot", opens: [{ use: "open", targetId: "rope" }] }],
      games: [{ ...game, starts: { ...starts, ...change } }],
    }).games?.[0]?.starts;
  expect(read({})).toStrictEqual(starts);
  for (const by of ["choice", "order"]) {
    const change = { allocation: { by }, late: { refuse: "The boat has left." } };
    expect(read(change)).toStrictEqual({ ...starts, ...change });
  }
  for (const [change, path] of [
    [{ allocation: { by: "order", stream: "weather" } }, "allocation.stream"],
    [{ initial: [first] }, "initial"],
    [{ late: { reserved: [{ id: "three", place: "closed" }] } }, "late.reserved[0].place"],
    [{ late: { reserved: [{ id: "three" }, { id: "four" }] } }, "late.reserved"],
    [{ initial: [first, { id: "two", held: ["purse"] }] }, "initial[1].held[0]"],
    [{ initial: [first, { id: "two", place: "outside" }] }, "initial[1].place"],
    [
      { initial: [{ id: "one", amounts: [{ thing: "purse", quantity: 0 }] }, { id: "two" }] },
      "initial[0].amounts[0].quantity",
    ],
    [
      { late: { reserved: [{ id: "three", knowHow: ["missing"] }] } },
      "late.reserved[0].knowHow[0]",
    ],
    [{ late: { refuse: " " } }, "late.refuse"],
  ] as const) {
    expect(() => read(change)).toThrow(
      expect.objectContaining({ path: `visitorPolicy.games[0].starts.${path}` }),
    );
  }
  expect(() => read({ late: { reserved: [{ id: "one" }] } })).toThrow("distinct entries");
  const pack = (stream: string) =>
    source({
      ...policy,
      games: [
        {
          ...game,
          starts: {
            ...starts,
            allocation: { by: "seeded", stream },
            initial: [{ id: "one", place: hall.id }, { id: "two" }],
          },
        },
      ],
    });
  expect((await validateWorldPack(await pack("weather"), ports)).ok).toBe(true);
  expect(await validateWorldPack(await pack("missing"), ports)).toMatchObject({
    ok: false,
    error: {
      code: "INVALID_POLICY",
      path: "manifest.policies[0].games[0].starts.allocation.stream",
    },
  });
});
