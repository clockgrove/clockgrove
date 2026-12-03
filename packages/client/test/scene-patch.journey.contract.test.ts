import { decodeScenePatch, type SceneProjection } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { applyScenePatch } from "../src/scene-patch.js";
import { snapshot } from "./convergence-fixture.js";

const projection = snapshot.payload;
/** One contiguous patch, encoded as the runtime sends it, decoded and applied. */
const step = (from: SceneProjection, operations: unknown[]) =>
  applyScenePatch(
    from,
    decodeScenePatch({
      fromRevision: from.revision,
      toRevision: from.revision + 1n,
      sourceEventIds: [],
      audienceHash: from.audienceHash,
      operations: operations.map((operation) =>
        JSON.parse(
          JSON.stringify(operation, (_key, value) =>
            typeof value === "bigint" ? value.toString() : value,
          ),
        ),
      ),
    }),
  );
/** Removes the fixture's keeper with everything that names it. */
const removeKeeper = [
  { op: "remove_entity", objectId: "keeper" },
  ...projection.presentationBindings.map((binding) => ({
    op: "remove_presentation",
    objectId: binding.objectId,
  })),
  ...projection.interactions.map((interaction) => ({
    op: "remove_interaction",
    objectId: interaction.entityId,
  })),
];

it("sets the pack, sets and clears routes, and removes an entity with its bindings", () => {
  const pack = { id: "clockgrove.fixture-hall", version: "2.0.0" };
  const routes = [{ frameId: "hall-frame", frameVersion: 1, from: ["0", "0"], to: ["4", "2"] }];
  const routed = step(projection, [
    { op: "set_pack", pack },
    { op: "set_routes", routes },
  ]);
  expect([routed.revision, routed.pack, routed.routes]).toEqual([
    projection.revision + 1n,
    pack,
    routes,
  ]);
  expect(step(routed, [{ op: "set_routes", routes: [] }])).not.toHaveProperty("routes");
  const left = step(projection, removeKeeper);
  expect([left.entities, left.presentationBindings, left.interactions]).toEqual([[], [], []]);
  // An entity that is not projected cannot keep a binding: the whole state is validated.
  expect(() => step(projection, [{ op: "remove_entity", objectId: "keeper" }])).toThrow();
});

it("keeps audio cues to projected actors and sets or clears the audio whole", () => {
  const audio = {
    soundtrack: { assetId: "hall-theme" },
    cues: [{ objectId: "keeper", event: "step", assetId: "step-1", priority: 2, since: 5n }],
  };
  const heard = step(projection, [{ op: "set_audio", audio }]);
  expect(heard.audio).toEqual(audio);
  // The keeper leaves: its cue goes with it, the soundtrack stays.
  expect(step(heard, removeKeeper).audio).toEqual({ soundtrack: audio.soundtrack, cues: [] });
  expect(step(heard, [{ op: "set_audio", audio: null }])).not.toHaveProperty("audio");
});

// Issue 267: a scratch reaches an open scene as `set_surfaces`; the client replaces the surfaces
// whole, drops a zone whose host object left the scene and stops naming a marker that left it.
it("applies set_surfaces patches and keeps surfaces to the projected scene", () => {
  const tiers = {
    low: { tint: "#c9a27a", opacity: 0.35, marks: false },
    medium: { tint: "#c9a27a", opacity: 0.45, marks: true },
    high: { tint: "#c9a27a", opacity: 0.5, marks: true },
  };
  const mark = { actorId: "keeper", at: 5n, intensity: 10000, point: { u: 3000, v: 7000 } };
  const zone = {
    channels: [{ channel: "wear", value: 300, max: 1000, bands: ["scratched"] }],
    treatments: [{ channel: "wear", band: "scratched", tiers }],
    marks: [mark],
  };
  const surfaces = {
    decals: { low: 0, medium: 12, high: 24 },
    zones: [
      {
        ...zone,
        zoneId: "coat",
        label: "The keeper's coat",
        host: { kind: "object", objectId: "keeper" },
        sentence: "The keeper's coat is scratched; most recently by Keeper.",
      },
      {
        ...zone,
        zoneId: "floor",
        label: "The hall floor",
        host: {
          kind: "region",
          regionId: "hall",
          frameId: "hall-frame",
          frameVersion: 1,
          min: ["0", "0"],
          max: ["100", "100"],
        },
        sentence: "The hall floor is scratched; most recently by Keeper.",
      },
    ],
  };
  const scratched = step(projection, [{ op: "set_surfaces", surfaces }]);
  expect(scratched.surfaces).toEqual(surfaces);
  // The keeper leaves: its coat's zone goes with it, and the floor's mark no longer names it.
  const left = step(scratched, removeKeeper);
  expect(left.surfaces?.zones.map((item) => item.zoneId)).toEqual(["floor"]);
  expect(left.surfaces?.zones[0]?.marks).toEqual([{ ...mark, actorId: null }]);
  expect(left.surfaces?.zones[0]?.sentence).toBe("The hall floor is scratched.");
  expect(step(scratched, [{ op: "set_surfaces", surfaces: null }])).not.toHaveProperty("surfaces");
});
