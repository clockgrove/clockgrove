import { ContractDecodeError, decodeScenePatch, decodeSceneSurfaces } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { scope, snapshot } from "../../../packages/client/test/convergence-fixture.js";
import { decodeWorldPresentations } from "../src/scene-look.js";
import {
  bootStatusText,
  presentationCause,
  reduceBoot,
  routeResolving,
  type WorldBootEvent,
} from "../src/world-boot.js";
import { objectSurfacePoint, surfaceSentences } from "../src/world-scene-adapter.js";
import { Headless3DAdapter } from "./headless-3d-adapter.js";

// Issue 267 / 648: the feed carries surface facts; the client derives the look from them and the
// pack's presentation, never stored, the same for a snapshot, a replay and a set_surfaces patch.
it("derives the surface look from the feed's facts and the pack's presentation, and refuses a decal budget that cannot hold the labelled zones' marks", () => {
  const scratched = {
    low: { tint: "#c9a27a", opacity: 0.35, marks: false },
    medium: { tint: "#c9a27a", opacity: 0.45, marks: true },
    high: { tint: "#c9a27a", opacity: 0.5, marks: true },
  };
  const dusty = {
    low: { tint: "#aaaaaa", opacity: 0, marks: false },
    medium: { tint: "#aaaaaa", opacity: 0.1, marks: false },
    high: { tint: "#aaaaaa", opacity: 0.2, marks: false },
  };
  const presented = (decals: { low: number; medium: number; high: number }) =>
    decodeWorldPresentations({
      presentationVersion: 1,
      presentations: [
        {
          presentation: {
            presentationVersion: 1,
            assetManifestVersion: 2,
            pack: { id: "clockgrove.fixture-hall", version: "1.0.0" },
            bindings: [
              {
                objectId: "keeper",
                assetId: "keeper-reviewed",
                animationFamily: "idle",
                accessibilityLabel: "Keeper resting",
              },
            ],
            effects: [],
            surfaces: {
              decals,
              zones: [
                { zoneId: "floor", label: "The hall floor" },
                { zoneId: "coat", label: "The keeper's coat" },
              ],
              treatments: [
                { channel: "wear", band: "scratched", phrase: "is scratched", tiers: scratched },
                { channel: "dust", band: "dusty", phrase: "gathers dust", tiers: dusty },
              ],
            },
          },
          drawable: [],
          activity: { families: ["idle"], moving: "w", shelter: "s", arrived: "e", seeking: "f" },
        },
      ],
    });
  const wire = {
    zones: [
      {
        zoneId: "floor",
        host: {
          kind: "region",
          regionId: "hall",
          frameId: "hall-frame",
          frameVersion: 1,
          min: ["0", "0"],
          max: ["100", "100"],
        },
        channels: [
          { channel: "wear", value: 40, max: 100, bands: ["scratched"] },
          { channel: "dust", value: 20, max: 100, bands: ["dusty"] },
        ],
        markCapacity: 2,
        marks: [
          { actorId: null, at: "1", intensity: 10000, point: { u: 3000, v: 7000 } },
          { actorId: null, at: "2", intensity: 5000, point: { u: 0, v: 10000 } },
        ],
      },
      {
        zoneId: "coat",
        host: { kind: "object", objectId: "keeper" },
        channels: [{ channel: "wear", value: 30, max: 100, bands: ["scratched"] }],
        markCapacity: 1,
        marks: [{ actorId: "keeper", at: "3", intensity: 2500, point: { u: 5000, v: 5000 } }],
      },
      // Unlabelled by the presentation: neither shown nor counted against the decal budget.
      {
        zoneId: "attic",
        host: { kind: "object", objectId: "keeper" },
        channels: [{ channel: "wear", value: 90, max: 100, bands: ["scratched"] }],
        markCapacity: 200,
        marks: [],
      },
    ],
  };
  const surfaces = decodeSceneSurfaces(wire);
  const base = snapshot.payload;
  const withSurfaces = new Headless3DAdapter(presented({ low: 0, medium: 3, high: 3 }));
  withSurfaces.loadSnapshot({ ...base, surfaces });
  const looked = withSurfaces.looked?.surfaces;
  expect(looked?.decals).toEqual({ low: 0, medium: 3, high: 3 });
  expect(
    looked?.zones.map(({ zoneId, label, treatments, sentence }) => ({
      zoneId,
      label,
      treatments: treatments.map(({ channel, band, tiers }) => [channel, band, tiers]),
      sentence,
    })),
  ).toEqual([
    {
      zoneId: "floor",
      label: "The hall floor",
      treatments: [
        ["wear", "scratched", scratched],
        ["dust", "dusty", dusty],
      ],
      sentence: "The hall floor is scratched, gathers dust.",
    },
    {
      zoneId: "coat",
      label: "The keeper's coat",
      treatments: [["wear", "scratched", scratched]],
      sentence: "The keeper's coat is scratched; most recently by Keeper resting.",
    },
  ]);
  expect(surfaceSentences(looked)).toEqual([
    { zoneId: "floor", sentence: "The hall floor is scratched, gathers dust." },
    {
      zoneId: "coat",
      sentence: "The keeper's coat is scratched; most recently by Keeper resting.",
    },
  ]);

  const high = withSurfaces.surfaceLook;
  expect([high?.budget, high?.withheld]).toEqual([3, 0]);
  expect(high?.zones.map((z) => [z.zoneId, z.layers.length, z.decals.length])).toEqual([
    ["floor", 2, 2],
    ["coat", 1, 1],
  ]);
  expect(high?.zones[0]?.layers).toEqual([
    { channel: "wear", band: "scratched", tint: "#c9a27a", opacity: 0.5 },
    { channel: "dust", band: "dusty", tint: "#aaaaaa", opacity: 0.2 },
  ]);
  // Newest mark first, so the second mark leads; the dust treatment draws no marks, so the tint is wear's.
  const [newest, oldest] = high?.zones[0]?.decals ?? [];
  expect([newest?.at, newest?.u, newest?.v, newest?.tint]).toEqual([2n, 0, 1, "#c9a27a"]);
  expect(newest?.length).toBeCloseTo(0.08, 12);
  expect(newest?.opacity).toBeCloseTo(0.675, 12);
  expect([oldest?.at, oldest?.u, oldest?.v, oldest?.length, oldest?.opacity]).toEqual([
    1n,
    0.3,
    0.7,
    0.12,
    1,
  ]);
  for (const decal of [newest, oldest])
    expect(decal?.angle).toSatisfy((a: number) => a >= 0 && a < Math.PI);
  const [coat] = high?.zones[1]?.decals ?? [];
  expect([coat?.actorId, coat?.at, coat?.u, coat?.v]).toEqual(["keeper", 3n, 0.5, 0.5]);

  withSurfaces.tier = "medium";
  const medium = withSurfaces.surfaceLook;
  expect([medium?.budget, medium?.withheld]).toEqual([3, 0]);
  expect(medium?.zones.map((z) => z.layers.map((l) => [l.channel, l.opacity]))).toEqual([
    [
      ["wear", 0.45],
      ["dust", 0.1],
    ],
    [["wear", 0.45]],
  ]);
  expect(
    medium?.zones.flatMap((z) =>
      z.decals.map((d) => [z.zoneId, d.actorId, d.at, d.u, d.v, d.tint, d.length, d.opacity]),
    ),
  ).toEqual([
    ["floor", null, 2n, 0, 1, "#c9a27a", 0.08, 0.675],
    ["floor", null, 1n, 0.3, 0.7, "#c9a27a", 0.12, 1],
    ["coat", "keeper", 3n, 0.5, 0.5, "#c9a27a", 0.06, 0.5125],
  ]);

  withSurfaces.tier = "low";
  expect(withSurfaces.surfaceLook?.zones.map((z) => z.layers.map((l) => l.opacity))).toEqual([
    [0.35],
    [0.35],
  ]);
  expect(withSurfaces.surfaceLook?.zones.flatMap((z) => z.decals)).toEqual([]);

  const replay = new Headless3DAdapter(presented({ low: 0, medium: 3, high: 3 }));
  replay.loadSnapshot({ ...base, surfaces });
  expect(replay.surfaceLook).toEqual(high);

  const patched = new Headless3DAdapter(presented({ low: 0, medium: 3, high: 3 }));
  patched.loadSnapshot(base);
  expect(patched.surfaceLook).toBeUndefined();
  patched.applyPatch(
    decodeScenePatch({
      fromRevision: base.revision,
      toRevision: base.revision + 1n,
      sourceEventIds: [],
      audienceHash: base.audienceHash,
      operations: [{ op: "set_surfaces", surfaces: wire }],
    }),
  );
  expect(patched.surfaceLook).toEqual(high);

  // Without the pack's surface presentation the feed's facts have no look.
  const bare = new Headless3DAdapter();
  bare.loadSnapshot({ ...base, surfaces });
  expect(bare.looked?.surfaces).toBeUndefined();

  // The labelled zones' wear draws marks at medium, so the budget must hold 2 + 1 marks there.
  const refused = new Headless3DAdapter(presented({ low: 0, medium: 2, high: 3 }));
  const load = () => refused.loadSnapshot({ ...base, surfaces });
  expect(load).toThrow(ContractDecodeError);
  expect(load).toThrow("surfaces.decals.medium: SURFACE_DECAL_BUDGET_EXCEEDED: holds 2 of 3 marks");

  // The shell carries the refusal to the text path naming the field; it is no missing atlas.
  const refusal = (() => {
    try {
      load();
    } catch (error) {
      return presentationCause(error);
    }
    throw new Error("the refused presentation must throw");
  })();
  expect(refusal).toEqual({
    reason: "presentation_refused",
    refusal: "surfaces.decals.medium: SURFACE_DECAL_BUDGET_EXCEEDED: holds 2 of 3 marks",
  });
  expect(presentationCause(new Error("atlas page missing"))).toEqual({
    reason: "assets_unavailable",
  });
  const revision = base.revision;
  let boot = routeResolving("boot", "/worlds/route");
  for (const event of [
    { type: "identify", scope },
    { type: "authorize" },
    { type: "join", scope },
    { type: "snapshot", scope, revision },
    { type: "assets", requestId: "boot" },
    { type: "fallback", requestId: "boot", revision, ...refusal },
  ] as WorldBootEvent[])
    boot = reduceBoot(boot, event);
  expect(bootStatusText(boot)).toBe(
    `Arrival: text scene ready at revision ${revision}; presentation refused: surfaces.decals.medium: SURFACE_DECAL_BUDGET_EXCEEDED: holds 2 of 3 marks.`,
  );
});

// Issue 267: an object-hosted zone's marks lie on the tilted floor (√3 of depth per unit down the
// screen), so a mark on the near half of the zone stays in front of the depth-writing ground.
it("keeps every point of an object-hosted zone on the floor's depth", () => {
  const shape = { x: 40, y: 120, z: 300, span: 64 };
  const floor = ([, y, z]: [number, number, number]) => z + Math.sqrt(3) * y;
  const centre = floor(objectSurfacePoint(shape, 0.5, 0.5));
  for (const [u, v] of [
    [0, 0],
    [0.5, 1],
    [1, 0.9],
    [0.2, 0.7],
  ] as const) {
    const point = objectSurfacePoint(shape, u, v);
    expect(floor(point)).toBeCloseTo(centre, 9);
    expect(point[0]).toBeCloseTo(shape.x + (u - 0.5) * shape.span, 9);
  }
  expect(objectSurfacePoint(shape, 0.5, 1)[2]).toBeGreaterThan(shape.z);
});
