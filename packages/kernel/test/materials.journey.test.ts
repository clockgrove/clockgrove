// test-tier: 0
// test-seconds: 1
// test-claim: Three validated packs choose damage, surface, repairs and spill effects by exact id.
//   Two actors inheriting an unresolved material are both diagnosed.
import { type AmountsPolicy, livingPhysics, type PhysicsState } from "@clockgrove/domain";
import { encodeResource, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { blowSteps, fallSteps, loadSteps, mendRefusal, wearSteps } from "../src/breakage.js";
import { stepElements } from "../src/elements.js";
import { actOnElements, initialWorldElements, worldElementRules } from "../src/world/elements.js";
import {
  buildFixtureSource,
  list,
  packPorts,
  repin,
  rewriteResource,
} from "./pack-fixtures/index.js";

async function pack(
  name: string,
  material: string,
  rows: Pick<AmountsPolicy, "materials" | "pours">,
) {
  const source = await buildFixtureSource("weather", { packId: "test." + name });
  const type = "clockgrove.physics";
  list(source, "components").push({ type, version: 1 });
  const path = "policies/behavior.json";
  list(source, "policies").push({ id: "weather.behavior", path, version: 1 });
  await repin(
    source,
    path,
    encodeResource({
      type: "clockgrove.world-behavior-policy",
      policy: {
        schemaVersion: 1,
        version: "materials",
        decisionIntervalMs: 60000n,
        hungerPerInterval: 100,
        wetnessPerInterval: 100,
        dryingPerInterval: 100,
        hungerWeight: 5000,
        shelterWeight: 5000,
        amounts: { schemaVersion: 1, kinds: [], ...rows },
      },
    }),
  );
  const next = await rewriteResource(source, "archetypes/cover.json", (doc) => {
    doc.components = {
      [type]: {
        type,
        version: 1,
        state: { material, movable: true, mass: 1000, shape: "box", breakable: true },
      },
    };
  });
  return validateWorldPack(next, packPorts);
}

function elementScene(id: string) {
  const where = new Map([[id, { spaceId: "bay" }]]);
  return {
    actor: "crew",
    where,
    was: where,
    broken: new Set<string>(),
    pieces: new Map<string, string>(),
    mass: () => 1000,
    placedBy: () => undefined,
    spared: () => false,
    upholds: () => false,
  };
}

it("rain wets oak with only a material fact and no classification records", () => {
  const start = initialWorldElements(
    {
      entities: [{ id: "crate" }],
      facts: [{ subject: "crate", fact: "material", value: "oak", status: "confirmed" }],
    },
    0n,
    1000n,
  );
  expect(start).toBeDefined();
  const step = stepElements(worldElementRules(start!), start!, elementScene("crate"), undefined, {
    rain: true,
    sun: false,
  });
  expect(step).toMatchObject({ ok: true, elements: { things: { crate: { wetness: "damp" } } } });

  expect(
    initialWorldElements(
      {
        entities: [{ id: "crate", material: "oak" }],
        elementClasses: [{ material: "iron", class: "hard" }],
      },
      0n,
      1000n,
    ),
  ).toBeUndefined();
});

it("uses common materials even when a manifest omits oak and labels iron as wood", () => {
  const elements = initialWorldElements(
    {
      entities: [{ id: "beam", material: "oak" }, { id: "bar" }],
      elementClasses: [{ material: "iron", class: "wood" }],
      fire: true,
      facts: [
        { subject: "bar", fact: "material", value: "iron", status: "confirmed" },
        { subject: "bar", fact: "heat", value: "burning", status: "confirmed" },
      ],
    },
    0n,
    1000n,
  )!;
  expect(worldElementRules(elements).materials).toEqual(
    new Map([
      ["beam", "wood"],
      ["bar", "hard"],
    ]),
  );
  expect(elements.things.bar?.heat).toBe("hot");
});

it("a builder breaks concrete and repairs a crack with mortar", async () => {
  const built = await pack("building", "concrete", {
    materials: [
      {
        id: "concrete",
        hardness: 6,
        brittle: 1,
        bears: 2,
        wear: 3,
        frictionMilli: 830,
        mendedBy: ["mortar"],
      },
      { id: "mortar" },
      { id: "wood", hardness: 7 },
    ],
  });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const amounts = built.value.behaviorPolicy!.amounts!;
  const { state } = built.value.definitions.archetypes.find((row) => row.id === "weather.cover")!
    .components["clockgrove.physics"] as { state: PhysicsState };
  expect(livingPhysics(state).friction).toBe(0.83);
  const slab = { ...state, name: "slab", step: "cracked" as const };
  const tool = { mass: 1000, material: "wood", name: "mallet" };
  expect(blowSteps(tool, slab, amounts)).toBe(3);
  expect(loadSteps(slab, 2001, amounts)).toBe(1);
  expect(wearSteps(slab, 3, amounts)).toBe(1);
  expect(mendRefusal(slab, slab, tool, ["concrete"], amounts)?.code).toBe("wrong-material");
  expect(
    mendRefusal(slab, { ...tool, material: "mortar" }, tool, ["concrete"], amounts),
  ).toBeUndefined();
});

it("a translated pack ignores English words inside an id and names every unresolved actor", async () => {
  const material = "vidrio glass";
  const result = await pack("taller", material, { materials: [{ id: material, brittle: 2 }] });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(fallSteps({ material, mass: 100 }, result.value.behaviorPolicy!.amounts)).toBe(2);
  const bad = await pack("taller", "glass sin registrar", {});
  expect(bad).toMatchObject({
    ok: false,
    error: {
      code: "UNKNOWN_MATERIAL",
      message:
        "manifest.actors[1]: weather.primary-cover names unknown material glass sin registrar\nmanifest.actors[2]: weather.secondary-cover names unknown material glass sin registrar",
    },
  });
});

it("a ship spills coolant, wets the lining and puts out a fire while fuel sustains it", async () => {
  const built = await pack("ship", "lining", {
    materials: [{ id: "lining", element: "cloth" }],
    pours: [
      { id: "coolant", wets: true, burns: false, extinguishes: true },
      { id: "fuel", wets: false, burns: true, extinguishes: false },
    ],
  });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  for (const value of ["coolant", "fuel"]) {
    const start = initialWorldElements(
      {
        amounts: built.value.behaviorPolicy!.amounts!,
        fire: true,
        entities: [{ id: "panel", material: "lining" }, { id: "tank" }],
        facts: (
          [
            ["capacity", 2],
            ["amount", 2],
            ["holds", value],
          ] as const
        ).map(([fact, v]) => ({
          subject: "tank",
          fact: String(fact),
          value: v,
          status: "confirmed",
        })),
      },
      0n,
      1000n,
    )!;
    const rules = worldElementRules(start);
    const scene = elementScene("panel");
    const lit = actOnElements(rules, start, scene, {
      kind: "hold",
      objectId: "torch",
      targetId: "panel",
      lit: true,
    });
    if (!lit.ok) throw new Error(lit.code);
    expect(lit.elements.things.panel?.heat).toBe("burning");
    const before = {
      ...lit.elements,
      things: { ...lit.elements.things, panel: { ...lit.elements.things.panel!, burnt: 1 } },
    };
    const step = actOnElements(rules, before, scene, {
      kind: "pour",
      objectId: "tank",
      into: "panel",
      spaceId: "bay",
    });
    if (!step.ok) throw new Error(step.code);
    expect(step.elements.spilled).toEqual([{ spaceId: "bay", substance: value, amount: 2 }]);
    expect(step.elements.things.panel).toMatchObject(
      value === "coolant"
        ? { heat: "charred", wetness: "soaked" }
        : { heat: "burning", wetness: "dry", burnt: 0 },
    );
  }
});
