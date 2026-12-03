import { readFileSync } from "node:fs";
import {
  decodeSceneMaterialDelivery,
  type SceneMaterialDelivery,
} from "@clockgrove/assets/presentation";
import { SceneCompatibilityError } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { snapshot } from "../../../packages/client/test/convergence-fixture.js";
import { decodeWorldPresentations, lookScene } from "../src/scene-look.js";
import {
  MATERIAL_DELIVERY_BUDGET,
  materialPageCost,
  selectMaterialRendition,
} from "../src/world-scene-adapter.js";
import { Headless3DAdapter } from "./headless-3d-adapter.js";

it("derives effects, lighting and materials from the feed's facts and the world's presentation, and delivers every channel while an albedo-only client selects density within budgets", () => {
  const declared = JSON.parse(
    readFileSync(new URL("../scene-budgets.json", import.meta.url), "utf8"),
  ).budgets;
  expect(MATERIAL_DELIVERY_BUDGET).toEqual({
    transferBytes: declared.assetBytes.limit,
    textureBytes: declared.atlasTextureBytes.limit,
  });
  const texture = (density: number, channel: number) => ({
    image: {
      sha256: String(channel).repeat(64),
      width: 8 * density,
      height: 8 * density,
      bytes: 100 * density,
    },
    compressed: { sha256: "a".repeat(64), format: "ktx2-uastc", bytes: 80 * density },
    frames: [{ atlasId: "atlas", x: 0, y: 0, width: 8 * density, height: 8 * density }],
  });
  const material = decodeSceneMaterialDelivery({
    materialVersion: 2,
    renditions: [1, 2, 4].map((density) => ({
      density,
      channels: Object.fromEntries(
        [
          "albedo",
          "normal",
          "height",
          "emissive",
          "roughness",
          "wetness",
          "wind",
          "flow",
          "ao",
          "translucency",
        ].map((channel, i) => [channel, texture(density, i)]),
      ),
    })),
  });
  const budget = { transferBytes: 1000, textureBytes: 4096 };
  expect(selectMaterialRendition(material, 1, budget)?.density).toBe(1);
  expect(selectMaterialRendition(material, 1.5, budget)?.density).toBe(2);
  expect(selectMaterialRendition(material, 4, { ...budget, textureBytes: 1024 })?.density).toBe(2);
  expect(selectMaterialRendition(material, 2, { ...budget, transferBytes: 150 })?.density).toBe(1);
  expect(
    selectMaterialRendition(material, 2, { transferBytes: 0, textureBytes: 0 }),
  ).toBeUndefined();
  // A device that samples a compressed format fetches the KTX2 file and uploads 16 bytes per 4×4
  // block (1 B/texel), so the same budget admits 4× where RGBA8 PNG pages stop at 2×.
  expect(
    materialPageCost({ image: { width: 10, height: 6, bytes: 7 }, compressed: { bytes: 5 } }, true),
  ).toEqual({
    transferBytes: 5,
    textureBytes: 96,
  });
  expect(
    materialPageCost(
      { image: { width: 10, height: 6, bytes: 7 }, compressed: { bytes: 5 } },
      false,
    ),
  ).toEqual({
    transferBytes: 7,
    textureBytes: 240,
  });
  expect(
    selectMaterialRendition(material, 4, { ...budget, textureBytes: 1024 }, ["albedo"], true)
      ?.density,
  ).toBe(4);
  expect(
    selectMaterialRendition(
      material,
      4,
      { transferBytes: 319, textureBytes: 1024 },
      ["albedo"],
      true,
    )?.density,
  ).toBe(2);
  expect(
    selectMaterialRendition(material, 2, { ...budget, textureBytes: 1024 }, ["albedo", "normal"])
      ?.density,
  ).toBe(1);
  // The pack binding's material is the default (idle) family's; the record's materials name others.
  const walk = { ...material, renditions: material.renditions.slice(0, 2) };
  const binding = {
    objectId: "keeper",
    assetId: "keeper-reviewed",
    animationFamily: "idle",
    accessibilityLabel: "Keeper resting",
  };
  const record = {
    presentation: {
      presentationVersion: 1,
      assetManifestVersion: 3,
      pack: { id: "clockgrove.fixture-hall", version: "1.0.0" },
      bindings: [{ ...binding, material }],
      effects: [
        { role: "puddle", assetId: "puddle", animationFamily: "loop", objectId: null },
        { role: "lantern", assetId: "lamp", animationFamily: "static", objectId: "keeper" },
        { role: "window", assetId: "window", animationFamily: "static", objectId: "keeper" },
      ],
    },
    drawable: ["keeper-reviewed/walk"],
    materials: { "keeper-reviewed/walk": walk },
    activity: { families: ["idle"], moving: "walk", shelter: "s", arrived: "e", seeking: "f" },
  };
  const malformed = { ...record, activity: { ...record.activity, moving: 3 } };
  expect(() =>
    decodeWorldPresentations({ presentationVersion: 1, presentations: [record, malformed] }),
  ).toThrow("presentations[1].activity.moving: expected string");
  const [route] = snapshot.payload.routes ?? [];
  const projection = {
    ...snapshot.payload,
    simulationTime: 0n,
    routes: [{ ...route!, from: ["-3", "4"], to: ["0", "6"] }],
  };
  const adapter = new Headless3DAdapter(
    decodeWorldPresentations({ presentationVersion: 1, presentations: [record], model: {} }),
  );
  adapter.loadSnapshot(projection);
  adapter.setReducedMotion(true);
  expect(adapter.bindings[0]?.material).toEqual(material);
  expect(adapter.nodes.get(projection.entities[0]!.objectId)?.material?.delivery).toEqual(material);
  const pose = projection.entities[0]!.pose;
  // A puddle at the route's floored midpoint, a lantern and a window at their projected object.
  expect(adapter.looked?.effects).toEqual([
    {
      role: "puddle",
      assetId: "puddle",
      animationFamily: "loop",
      pose: { ...pose, coordinates: ["-2", "5"] },
    },
    { role: "lantern", assetId: "lamp", animationFamily: "static", pose },
    { role: "window", assetId: "window", animationFamily: "static", pose },
  ]);
  expect(adapter.looked?.lighting).toEqual({
    directional: [
      { kind: "sun", direction: [Math.cos(-Math.PI / 2), 0, 1], colour: "#fff1d6", intensity: 0 },
      {
        kind: "moon",
        direction: [-Math.cos(-Math.PI / 2), -0, -1],
        colour: "#cbdcff",
        intensity: Math.PI * 0.25,
      },
    ],
    placed: ["lantern", "window"].map((kind) => ({
      kind,
      pose,
      colour: "#ffb966",
      intensity: 1500,
      rangeMetres: 14.4,
    })),
    weatherIntensity: 0.6,
    gradingKey: "night",
    environment: {
      daylight: 0,
      ambientColour: "#9caeca",
      ambientIntensity: Math.PI * 0.4,
      backgroundColour: "#192b20",
      fogColour: "#25334c",
      gradeColour: "#d6dfff",
    },
  });
  adapter.loadSnapshot({
    ...projection,
    revision: projection.revision + 1n,
    simulationTime: 43_200_000n,
    weather: { rainIntensity: 0 },
    movements: [{ objectId: projection.entities[0]!.objectId, status: "active", startedAt: 0n }],
  });
  expect(adapter.bindings[0]?.material).toEqual(walk);
  const noon = adapter.looked?.lighting;
  expect(noon?.directional.map((light) => light.intensity)).toEqual([Math.PI, 0]);
  expect(noon?.placed.map((light) => light.intensity)).toEqual([0, 0]);
  expect(noon?.gradingKey).toBe("day");
  expect(noon?.environment).toEqual({
    daylight: 1,
    ambientColour: "#ffffff",
    ambientIntensity: Math.PI,
    backgroundColour: "#3f6b3a",
    fogColour: "#43534b",
    gradeColour: "#ffffff",
  });
  // The fixture world's committed presentation has no materials, so its scene carries no lighting.
  const fixture = new Headless3DAdapter(
    decodeWorldPresentations(
      JSON.parse(
        readFileSync(
          new URL("../../../worlds/fixture/reference/runtime.json", import.meta.url),
          "utf8",
        ),
      ),
    ),
  );
  fixture.loadSnapshot(snapshot.payload);
  expect([fixture.looked?.lighting, fixture.bindings[0]?.material]).toEqual([undefined, undefined]);
  expect(adapter.scene?.entities[0]?.presentation).toEqual(
    snapshot.payload.entities[0]?.presentation,
  );
  expect(adapter.reducedMotion).toBe(true);
  expect(() =>
    decodeSceneMaterialDelivery({ ...material, renditions: [material.renditions[0]] }),
  ).toThrow("expected sorted unique densities 1, 2 and optional 4");
  // A version-1 (BC3 DDS) delivery gets the stable compatibility code, not a field error.
  let legacy: unknown;
  try {
    decodeSceneMaterialDelivery({ ...material, materialVersion: 1 });
  } catch (error) {
    legacy = error;
  }
  expect(legacy).toBeInstanceOf(SceneCompatibilityError);
  expect((legacy as SceneCompatibilityError).code).toBe("unsupported_material_version");
  const invalid: SceneMaterialDelivery = {
    ...material,
    renditions: material.renditions.map((r) => ({
      ...r,
      channels: {
        ...r.channels,
        albedo: { ...r.channels.albedo, frames: [{ x: 1, y: 0, width: 999, height: 8 }] },
      },
    })),
  };
  expect(() => decodeSceneMaterialDelivery(invalid)).toThrow("frame exceeds texture bounds");
});

it("draws each actor in its activity's family when the pack draws it, and refuses a malformed record naming the field", () => {
  const runtime = JSON.parse(
    readFileSync(
      new URL("../../../worlds/fixture/reference/runtime.json", import.meta.url),
      "utf8",
    ),
  );
  const [fixture] = decodeWorldPresentations(runtime);
  if (!fixture) throw new Error("missing fixture presentation");
  const [keeper] = snapshot.payload.entities;
  // The feed's facts: which actors move, what each one is doing and whether it stands at its target.
  const facts = (
    movements: readonly [string, "active" | "completed"][],
    activities: readonly [string, string, boolean][],
  ) =>
    ({
      ...snapshot.payload,
      entities: ["fixture.keeper", "fixture.companion", "fixture.dependent", "fixture.den"].map(
        (objectId) => ({ ...keeper!, objectId }),
      ),
      movements: movements.map(([objectId, status]) =>
        status === "active"
          ? { objectId, status, startedAt: 1n }
          : { objectId, status, startedAt: 1n, endedAt: 2n },
      ),
      activities: activities.map(([objectId, action, atTarget]) => ({
        objectId,
        action,
        ...(atTarget ? { atTarget: true } : {}),
      })),
    }) as never;
  const families = (scene: unknown, record = fixture) =>
    lookScene(scene as never, [record]).presentationBindings.map((binding) => [
      binding.objectId,
      binding.animationFamily,
    ]);
  // Moving walks, a shelter routine shelters, a seek at its target eats; the den's static family is
  // no activity family and stays; the unprojected cedar, herb, trash can and feeder are not drawn.
  expect(
    families(
      facts(
        [
          ["fixture.keeper", "active"],
          ["fixture.den", "active"],
        ],
        [
          ["fixture.keeper", "seek-food", true],
          ["fixture.companion", "seek-shelter", false],
          ["fixture.dependent", "seek-water", true],
        ],
      ),
    ),
  ).toEqual([
    ["fixture.keeper", "walk"],
    ["fixture.companion", "shelter"],
    ["fixture.dependent", "eat"],
    ["fixture.den", "static"],
  ]);
  // A seek short of its target sniffs; staying, a completed movement or no activity keeps idle.
  const seeking = facts(
    [["fixture.companion", "completed"]],
    [
      ["fixture.keeper", "seek-food", false],
      ["fixture.companion", "stay", true],
    ],
  );
  expect(families(seeking)).toEqual([
    ["fixture.keeper", "sniff"],
    ["fixture.companion", "idle"],
    ["fixture.dependent", "idle"],
    ["fixture.den", "static"],
  ]);
  // A family the pack does not draw for the asset falls back to the binding's default.
  const undrawable = { ...fixture, drawable: fixture.drawable.filter((d) => d !== "keeper/sniff") };
  expect(families(seeking, undrawable)[0]).toEqual(["fixture.keeper", "idle"]);
  // The golden feed's keeper, moving under a generated pack that draws its walk (from the runtime's
  // former derivation): the binding names the walk; its material is the client's own choice.
  const [generated] = decodeWorldPresentations({
    presentationVersion: 1,
    presentations: [
      {
        presentation: {
          presentationVersion: 1,
          assetManifestVersion: 3,
          pack: { id: "generated-world", version: "1.0.0" },
          bindings: [
            {
              objectId: "keeper",
              assetId: "keeper-reviewed",
              animationFamily: "idle",
              accessibilityLabel: "Keeper resting",
            },
          ],
          effects: [],
        },
        drawable: ["keeper-reviewed/walk"],
        activity: {
          families: ["idle"],
          moving: "walk",
          shelter: "shelter",
          arrived: "eat",
          seeking: "sniff",
        },
      },
    ],
  });
  const moving = {
    ...snapshot.payload,
    pack: { id: "generated-world", version: "1.0.0" },
    movements: [{ objectId: keeper!.objectId, status: "active" as const, startedAt: 1n }],
  };
  expect(lookScene(moving, generated ? [generated] : []).presentationBindings).toEqual([
    {
      objectId: "keeper",
      assetId: "keeper-reviewed",
      animationFamily: "walk",
      accessibilityLabel: "Keeper resting",
    },
  ]);
  // The client refuses a malformed presentation record when it loads the pack, naming the field.
  const malformed = structuredClone(runtime);
  malformed.presentations[0].presentation.bindings[0].assetId = 7;
  expect(() => decodeWorldPresentations(malformed)).toThrow(
    "presentations[0].presentation.bindings[0].assetId: expected a non-empty string",
  );
});
