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

const doc = readFileSync(new URL("../docs/resident-rounds.md", import.meta.url), "utf8");
const { residentRounds } = JSON.parse(doc.split("```json")[1]!.split("```")[0]!);
const [round] = residentRounds;
const named = (id: string) => ({ id, name: id, description: "The " + id + "." });
const policy = {
  type: "clockgrove.visitor-policy",
  schemaVersion: 1,
  entrySpaceId: "hall",
  livingOnly: true,
  carrying: true,
  mobility: {
    archetypes: [{ id: "thing", mobility: "world" }],
    bindings: [
      {
        policyId: "walk",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "unit.route",
        rules: { pickup: "allow", drop: "allow", give: "allow", crossSpace: "allow" },
      },
    ],
    acceptsGifts: ["keeper"],
  },
  spaces: [
    { ...named("hall"), exits: [{ name: "outside", to: "pier" }] },
    { ...named("pier"), exits: [{ name: "inside", to: "hall" }] },
  ],
  entities: ["courier", "keeper", "pin", "bell", "letter", "box"].map(named),
  residentRounds,
};

const ports: WorldPackPorts = {
  canonicalBytes: encodeResource,
  commandCatalog: [],
  async sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
  },
};

async function pack(actorId: string, start: string) {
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
      await resource("unit.clock", { ...(fixture("policies/clock") as object), time: "play" }),
      await resource("unit.visitors", { ...policy, residentRounds: [{ ...round, actorId }] }),
    ],
    spaces: await Promise.all(policy.spaces.map(({ id }) => resource(id, { ...hall, id }))),
    archetypes: [
      await resource("person", {
        id: "person",
        version: 1,
        traits: [],
        components: { [type]: { type, version: 1, state: { mode: "interpreted" } } },
      }),
      await resource("thing", { id: "thing", version: 1, traits: [], components: {} }),
    ],
    actors: await Promise.all(
      policy.entities.map(({ id }) =>
        resource(id, {
          id,
          archetype: { id: id === "courier" || id === "keeper" ? "person" : "thing", version: 1 },
          traits: [],
          overrides: [],
          capabilities: [],
          placement: {
            space: { id: id === "courier" ? start : id === "bell" ? "pier" : "hall", version: 1 },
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
  expect(await pack("courier", "hall")).toMatchObject({ ok: true });
  for (const [actor, start, field] of [
    ["courier", "pier", "startSpaceId"],
    ["box", "hall", "actorId"],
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
    [{ steps: [{ kind: "swap", objectId: "bell", leaveId: "bell" }] }, "steps[0].leaveId"],
    [{ steps: [{ kind: "give", objectId: "bell", recipientId: "pin" }] }, "steps[0].recipientId"],
    [{ steps: [{ kind: "take", objectId: "missing" }] }, "steps[0].objectId"],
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
