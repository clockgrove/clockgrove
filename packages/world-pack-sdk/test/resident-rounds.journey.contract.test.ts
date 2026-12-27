// test-tier: 0
// test-seconds: 0.1
// test-claim: Living rounds and decision menus bind to real exits and placed characters, with a usable decision fallback.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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

async function pack(actorId: string, start: string, time = "play", extra: object = {}) {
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
        ...extra,
        residentRounds: [{ ...round, actorId }],
      }),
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
          placement: {
            space: {
              id: id === "port.courier" ? start : id === "port.bell" ? "port.pier" : "port.hall",
              version: 1,
            },
            coordinates: [100n, 100n],
          },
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
  expect(await pack("port.courier", "port.hall", "own")).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path: expect.stringMatching(/\.residentRounds$/u) },
  });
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
  expect(await validate("port.keeper", "own")).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path: expect.stringMatching(/\.residentDecisions$/u) },
  });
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
      game: { harm: true },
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
      game: { harm: true },
      playerNeeds: { harmSteps: { blow: 1500, residents } },
      residentRounds,
    });
  expect(() => read(false)).toThrow(/permission/u);
  expect(read(true).residentRounds).toEqual(residentRounds);
});
