// test-tier: 0
// test-seconds: 0.1
// test-claim: A living pack declares a timed round with a loose exchange and delivery, bound to real exits and a placed character.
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

async function pack(actorId: string, start: string, time = "play") {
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
      await resource("unit.visitors", { ...policy, residentRounds: [{ ...round, actorId }] }),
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
