import { createHash } from "node:crypto";
import { livingPhysics, type PhysicsState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  buildWorldPack,
  encodeResource,
  type MaterialDecisionPort,
  NAMED_RANDOM_ALGORITHM,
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
const authored = {
  movable: true,
  mass: 450,
  material: "granite",
  shape: "sphere",
  breakable: false,
};

/**
 * `traits` adds one physics trait per state; `override` adds an actor of the archetype overriding
 * its physics with that state; `materialClasses` goes into the manifest as given.
 */
async function source(
  state?: unknown,
  type = "clockgrove.physics",
  extra: { traits?: unknown[]; override?: unknown; materialClasses?: unknown } = {},
) {
  const traits = await Promise.all(
    (extra.traits ?? []).map(async (trait, index) => {
      const bytes = encodeResource({
        id: `unit.t${index}`,
        version: 1,
        traits: [],
        components: { [type]: { type, version: 1, state: trait } },
      });
      const path = `t${index}.json`;
      return {
        bytes,
        entry: { id: `unit.t${index}`, version: 1, path, sha256: await ports.sha256(bytes) },
      };
    }),
  );
  const archetype = encodeResource({
    id: "unit.rock",
    version: 1,
    traits: [],
    components: state === undefined ? {} : { [type]: { type, version: 1, state } },
  });
  const actor =
    extra.override === undefined
      ? undefined
      : encodeResource({
          id: "unit.statue",
          archetype: { id: "unit.rock", version: 1 },
          traits: [],
          overrides: [{ type, version: 1, state: extra.override }],
          capabilities: [],
        });
  const clock = encodeResource({
    type: "clockgrove.clock-policy",
    epoch: 0n,
    wallEpoch: "2026-01-01T00:00:00.000Z",
    simulationMillisecondsPerWallMillisecond: 1,
    decisionIntervalMs: 60000n,
  });
  return {
    manifest: {
      schemaVersion: 2,
      id: "unit.physics",
      version: "1.0.0",
      engineCompatibility: ">=1.0.0 <2.0.0",
      dependencies: [],
      components: state === undefined ? [] : [{ type, version: 1 }],
      archetypes: [
        {
          id: "unit.rock",
          version: 1,
          path: "rock.json",
          sha256: await ports.sha256(archetype),
        },
      ],
      traits: traits.map((trait) => trait.entry),
      actors: actor
        ? [
            {
              id: "unit.statue",
              version: 1,
              path: "statue.json",
              sha256: await ports.sha256(actor),
            },
          ]
        : [],
      spaces: [],
      rules: [],
      capabilities: [],
      policies: [
        { id: "unit.clock", version: 1, path: "clock.json", sha256: await ports.sha256(clock) },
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
      ...(extra.materialClasses === undefined ? {} : { materialClasses: extra.materialClasses }),
    },
    resources: {
      "rock.json": archetype,
      "clock.json": clock,
      ...Object.fromEntries(traits.map((trait) => [trait.entry.path, trait.bytes])),
      ...(actor ? { "statue.json": actor } : {}),
    },
    dependencyArtifacts: [],
  };
}

it("preserves optional physics and refuses malformed fields and unknown types", async () => {
  for (const state of [authored, undefined]) {
    const result = await validateWorldPack(await source(state), ports);
    expect(result.ok && result.value.definitions.archetypes[0]?.components).toEqual(
      state === undefined
        ? {}
        : { "clockgrove.physics": { type: "clockgrove.physics", version: 1, state } },
    );
  }
  await expect(source({ ...authored, mass: 0.5 })).rejects.toThrow(
    "resource numbers must be safe integers",
  );
  for (const [field, value] of [
    ["movable", 1],
    ["mass", 0],
    ["material", " "],
    ["shape", "cloud"],
    ["breakable", "yes"],
  ] as const) {
    expect(await validateWorldPack(await source({ ...authored, [field]: value }), ports)).toEqual({
      ok: false,
      error: {
        code: "INVALID_STATE",
        path: `manifest.archetypes[0]#archetype.components["clockgrove.physics"].state.${field}`,
        message: expect.any(String),
      },
    });
  }
  expect(await validateWorldPack(await source(authored, "clockgrove.unknown"), ports)).toEqual({
    ok: false,
    error: {
      code: "UNKNOWN_COMPONENT_TYPE",
      path: "manifest.components[0].type",
      message: "unknown component type",
    },
  });
});

it("validates physics even on unreferenced traits", async () => {
  async function withTrait(mass: number) {
    const pack = await source({ ...authored, mass });
    const { archetypes, ...manifest } = pack.manifest;
    return validateWorldPack(
      { ...pack, manifest: { ...manifest, archetypes: [], traits: archetypes } },
      ports,
    );
  }

  const valid = await withTrait(authored.mass);
  expect(valid.ok && valid.value.definitions.traits[0]?.components).toEqual({
    "clockgrove.physics": { type: "clockgrove.physics", version: 1, state: authored },
  });
  expect(await withTrait(0)).toEqual({
    ok: false,
    error: {
      code: "INVALID_STATE",
      path: 'manifest.traits[0]#components["clockgrove.physics"].state.mass',
      message: expect.any(String),
    },
  });
});

it("validates a declared surface class or numbers and refuses others at their path", async () => {
  for (const surface of ["ice", { frictionMilli: 2000, restitutionMilli: 0 }]) {
    const result = await validateWorldPack(await source({ ...authored, surface }), ports);
    expect(result.ok).toBe(true);
  }
  for (const [surface, field] of [
    ["lava", ""],
    [{ frictionMilli: 2001, restitutionMilli: 0 }, ".frictionMilli"],
    [{ frictionMilli: 0, restitutionMilli: 1001 }, ".restitutionMilli"],
  ] as const) {
    expect(await validateWorldPack(await source({ ...authored, surface }), ports)).toEqual({
      ok: false,
      error: {
        code: "INVALID_STATE",
        path: `manifest.archetypes[0]#archetype.components["clockgrove.physics"].state.surface${field}`,
        message: expect.any(String),
      },
    });
  }
});

const materials = (...names: string[]) => names.map((material) => ({ ...authored, material }));
const classes = { "icy pond surface": "ice", "rubber-coated iron": "rubber", "steel wool": "lava" };
type Decide = MaterialDecisionPort["decide"];
function scripted(
  budget: number,
  answer: (material: string) => Awaited<ReturnType<Decide>> = (material) => ({
    kind: "chosen",
    label: classes[material as keyof typeof classes],
  }),
) {
  const asked: string[] = [];
  const port: MaterialDecisionPort = {
    budget,
    async decide(request) {
      expect(request.classes).toContain("ice");
      asked.push(request.material);
      return answer(request.material);
    },
  };
  return { asked, port };
}
const freeText = () =>
  source(materials("icy pond surface")[0], undefined, {
    traits: materials("rubber-coated iron", "wood", "steel wool"),
  });
const unclassified = (material: string) => ({ material, class: "generic", classified: false });

it("classifies free-text materials once at build and reuses the recorded classes", async () => {
  const { asked, port } = scripted(10);
  const built = await buildWorldPack(await freeText(), { ...ports, materialDecision: port });
  const record = [
    { material: "icy pond surface", class: "ice", classified: true },
    { material: "rubber-coated iron", class: "rubber", classified: true },
    unclassified("steel wool"),
  ];
  expect(asked).toEqual(["icy pond surface", "rubber-coated iron", "steel wool"]);
  expect(built.ok && built.value.materialClasses).toEqual(record);
  expect(built.ok && new TextDecoder().decode(built.value.bytes.content)).toContain(
    '"materialClasses":[{"class":"ice","classified":true,"material":"icy pond surface"}',
  );

  // The same port decides nothing again, even for the source as first given.
  const same = await buildWorldPack(await freeText(), { ...ports, materialDecision: port });
  expect(asked).toHaveLength(3);
  expect(same.ok && same.value.artifact).toEqual(built.ok && built.value.artifact);

  // The built source records every class, the unclassified default too, so a rebuild with any port
  // or none decides nothing and gives the same artifact.
  const recorded = built.ok ? built.value.source : undefined;
  expect((recorded as { manifest: { materialClasses: unknown } }).manifest.materialClasses).toEqual(
    record,
  );
  const again = scripted(10);
  for (const rebuildPorts of [ports, { ...ports, materialDecision: again.port }]) {
    const rebuilt = await buildWorldPack(recorded, rebuildPorts);
    expect(rebuilt.ok && rebuilt.value.artifact).toEqual(built.ok && built.value.artifact);
  }
  expect(again.asked).toEqual([]);

  const validated = await validateWorldPack(recorded, ports);
  const states = validated.ok
    ? [...validated.value.definitions.archetypes, ...validated.value.definitions.traits].map(
        (definition) =>
          (definition.components["clockgrove.physics"] as { state: PhysicsState }).state,
      )
    : [];
  expect(
    states.map((state) => [
      state.surface,
      livingPhysics(state).friction,
      livingPhysics(state).restitution,
    ]),
  ).toEqual([
    ["ice", 0.03, 0.1],
    ["rubber", 0.9, 0.8],
    [undefined, 0.5, 0.3],
    [undefined, 0.5, 0.2],
  ]);
});

it("keeps a spent budget's default when the same port rebuilds the first source", async () => {
  const { asked, port } = scripted(1);
  const first = await buildWorldPack(await freeText(), { ...ports, materialDecision: port });
  const again = await buildWorldPack(await freeText(), { ...ports, materialDecision: port });
  expect(asked).toEqual(["icy pond surface"]);
  expect(first.ok && first.value.materialClasses).toEqual([
    { material: "icy pond surface", class: "ice", classified: true },
    unclassified("rubber-coated iron"),
    unclassified("steel wool"),
  ]);
  expect(again.ok && again.value.artifact).toEqual(first.ok && first.value.artifact);
});

it("shares one decision between concurrent builds with the same port", async () => {
  const { asked, port: quick } = scripted(10);
  // Each decision takes a while, so both builds reach the same material before either is answered.
  const port: MaterialDecisionPort = {
    budget: quick.budget,
    decide: (request) =>
      new Promise((resolve) => setTimeout(() => resolve(quick.decide(request)), 20)),
  };
  const [one, two] = await Promise.all([
    buildWorldPack(await freeText(), { ...ports, materialDecision: port }),
    buildWorldPack(await freeText(), { ...ports, materialDecision: port }),
  ]);
  expect(asked).toEqual(["icy pond surface", "rubber-coated iron", "steel wool"]);
  expect(two.ok && two.value.artifact).toEqual(one.ok && one.value.artifact);
});

it("keeps the table surface for an actor override despite a conflicting record", async () => {
  const pack = (record?: unknown) =>
    source(authored, undefined, {
      override: { ...authored, material: "oak" },
      materialClasses: record,
    });
  const { asked, port } = scripted(10, () => ({ kind: "chosen", label: "ice" }));
  const built = await buildWorldPack(await pack(), { ...ports, materialDecision: port });
  expect(built.ok).toBe(true);
  expect(asked).toEqual(["granite", "oak"]);
  const record = built.ok ? built.value.materialClasses : [];
  expect(record).toEqual([
    { material: "granite", class: "ice", classified: true },
    { material: "oak", class: "ice", classified: true },
  ]);
  const validated = await validateWorldPack(await pack(record), ports);
  expect(validated.ok && validated.value.materialClasses).toEqual(record);
  expect(validated.ok && validated.value.definitions.actors[0]?.overrides).toEqual([
    {
      type: "clockgrove.physics",
      version: 1,
      state: { ...authored, material: "oak" },
    },
  ]);
});

it("gives the default class, unclassified, without a port, budget or answer", async () => {
  const pack = await source(materials("icy pond surface")[0], undefined, {
    traits: materials("steel wool"),
  });
  const fallback = [unclassified("icy pond surface"), unclassified("steel wool")];
  const failing = [
    scripted(0),
    scripted(10, () => ({ kind: "failed", code: "timeout" })),
    scripted(10, () => {
      throw new Error("gateway down");
    }),
  ];
  for (const port of [undefined, ...failing.map((item) => item.port)]) {
    const built = await buildWorldPack(pack, port ? { ...ports, materialDecision: port } : ports);
    expect(built.ok && built.value.materialClasses).toEqual(fallback);
  }
  expect(failing.map((item) => item.asked.length)).toEqual([0, 2, 2]);
});

it("refuses a malformed material record at its path", async () => {
  const icy = { material: "icy pond surface", class: "ice", classified: true };
  for (const [materialClasses, path] of [
    [[{ ...icy, class: "lava" }], "manifest.materialClasses[0].class"],
    [[{ ...icy, material: "ice" }], "manifest.materialClasses[0].material"],
    [[icy, { ...icy, material: "a" }], "manifest.materialClasses[1].material"],
  ] as const) {
    const result = await validateWorldPack(
      await source(authored, undefined, { materialClasses }),
      ports,
    );
    expect(result.ok || result.error).toEqual({
      code: "MALFORMED_SOURCE",
      path,
      message: expect.any(String),
    });
  }
});
