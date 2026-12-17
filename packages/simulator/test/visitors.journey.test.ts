import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import {
  decideVisitorAction,
  lookAsVisitor,
  replayVisitorTransition,
  type VisitorTransition,
} from "@clockgrove/kernel";
import { buildWorldPack, decodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "./fixtures/visitor-world.js";

it("walks the seeded lighthouse route, refuses the private store and resumes at the replayed anchor", async () => {
  const source = await buildVisitorWorldSource();
  const ports = { sha256: sha256Hex };
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  expect(policy.entrySpaceId).toBe("beacon.hall");
  expect(policy.spaces.map(({ id, exits }) => [id, exits])).toEqual([
    [
      "beacon.hall",
      [
        { name: "north", to: "beacon.gallery" },
        { name: "east", to: "beacon.store" },
      ],
    ],
    [
      "beacon.gallery",
      [
        { name: "south", to: "beacon.hall" },
        { name: "up", to: "beacon.tower" },
      ],
    ],
    ["beacon.tower", [{ name: "down", to: "beacon.gallery" }]],
    ["beacon.store", [{ name: "west", to: "beacon.hall" }]],
  ]);
  expect(policy.spaces.find(({ id }) => id === "beacon.store")?.denyEntry).toBe(
    "Only lighthouse staff may enter the oil store.",
  );
  const occupants = seeded.value.bundle.state.entities.map(({ objectId, spaceId }) => {
    const entity = policy.entities.find(({ id }) => id === objectId);
    return [spaceId, entity?.name, entity?.description];
  });
  expect(occupants).toEqual(
    expect.arrayContaining([
      ["beacon.hall", "Keeper", "A watchful keeper in a salt-stained coat."],
      ["beacon.gallery", "Pilot", "A harbor pilot with a folded tide table."],
      ["beacon.tower", "Lamp", "A polished lamp turns inside the lens."],
    ]),
  );

  const state = seeded.value.bundle.state;
  expect(policy.mobility?.archetypes).toEqual([
    { id: "beacon.hammer-kind", mobility: "world" },
    { id: "beacon.desk-kind", mobility: "anchored" },
    { id: "beacon.chair-kind", mobility: "space" },
    { id: "beacon.chest-kind", mobility: "anchored", container: { open: true } },
    { id: "beacon.axe-01-kind", mobility: "world" },
  ]);
  for (const [id, archetypeId, capacity] of [
    ["beacon.hammer", "beacon.hammer-kind@1", 1],
    ["beacon.desk", "beacon.desk-kind@1", 1],
    ["beacon.chair", "beacon.chair-kind@1", 1],
    ["beacon.chest", "beacon.chest-kind@1", 4],
    ["beacon.axe-01", "beacon.axe-01-kind@1", 1],
  ] as const) {
    const prop = state.entities.find((entity) => entity.objectId === id);
    expect(prop?.archetypeId).toBe(archetypeId);
    expect(prop?.containment).toEqual({ kind: "object", capacity });
  }
  const history: VisitorTransition[] = [];
  let anchor: SpaceId | null = null;
  function visit(action: Parameters<typeof decideVisitorAction>[2]) {
    const result = decideVisitorAction(policy, anchor, action);
    if (!result.ok) throw new Error(result.reason);
    if (result.transition) history.push(result.transition);
    anchor = result.spaceId;
    return lookAsVisitor(policy, anchor, state);
  }

  const north = { kind: "move", exit: "north" } as const;
  expect(decideVisitorAction(policy, null, north)).toEqual({
    ok: false,
    code: "not-joined",
    reason: "Join as a visitor first.",
  });
  expect(decideVisitorAction(policy, decodeOpaqueId("missing", "SpaceId"), north)).toEqual({
    ok: false,
    code: "unknown-space",
    reason: "This space is unavailable to visitors.",
  });
  expect(visit({ kind: "join" })).toEqual({
    ok: true,
    spaceId: "beacon.hall",
    name: "Lighthouse hall",
    description: "Wet coats hang beside the iron stairs. A blue door opens onto the gallery.",
    exits: [
      { name: "north", to: "beacon.gallery", destination: "Chart gallery" },
      { name: "east", to: "beacon.store", destination: "Oil store" },
    ],
    entities: [
      {
        id: "beacon.master",
        name: "Keeper",
        description: "A watchful keeper in a salt-stained coat.",
      },
      { id: "beacon.larder", name: "Larder", description: "A wooden cupboard full of oatcakes." },
      { id: "beacon.cistern", name: "Cistern", description: "A rainwater tank with a brass tap." },
      { id: "beacon.hammer", name: "Hammer", description: "A claw hammer with a worn ash handle." },
      { id: "beacon.desk", name: "Desk", description: "A chart desk bolted to the floor." },
      { id: "beacon.chair", name: "Chair", description: "A high-backed oak chair." },
      { id: "beacon.chest", name: "Chest", description: "A sea chest with a hinged lid." },
      { id: "beacon.axe-01", name: "Axe", description: "A sharp axe with a red head." },
    ],
  });
  expect(decideVisitorAction(policy, anchor, { kind: "move", exit: "east" })).toEqual({
    ok: false,
    code: "entry-denied",
    reason: "Only lighthouse staff may enter the oil store.",
  });
  expect(decideVisitorAction(policy, anchor, { kind: "move", exit: "up" })).toEqual({
    ok: false,
    code: "no-exit",
    reason: "There is no such exit here.",
  });
  expect(visit(north)).toEqual({
    ok: true,
    spaceId: "beacon.gallery",
    name: "Chart gallery",
    description: "A brass rail holds old charts flat against the sea breeze.",
    exits: [
      { name: "south", to: "beacon.hall", destination: "Lighthouse hall" },
      { name: "up", to: "beacon.tower", destination: "Lantern room" },
    ],
    entities: [
      {
        id: "beacon.pilot",
        name: "Pilot",
        description: "A harbor pilot with a folded tide table.",
      },
    ],
  });
  expect(visit({ kind: "move", exit: "up" })).toEqual({
    ok: true,
    spaceId: "beacon.tower",
    name: "Lantern room",
    description: "The lighthouse lens throws bands of light across the glass.",
    exits: [{ name: "down", to: "beacon.gallery", destination: "Chart gallery" }],
    entities: [
      { id: "beacon.lamp", name: "Lamp", description: "A polished lamp turns inside the lens." },
    ],
  });
  expect(history).toEqual([
    { kind: "joined", spaceId: "beacon.hall" },
    { kind: "moved", fromSpaceId: "beacon.hall", exit: "north", spaceId: "beacon.gallery" },
    { kind: "moved", fromSpaceId: "beacon.gallery", exit: "up", spaceId: "beacon.tower" },
  ]);
  let restored: SpaceId | null = null;
  for (const transition of history) {
    const result = replayVisitorTransition(restored, transition);
    if (!result.ok) throw new Error(result.code);
    restored = result.spaceId;
  }
  expect(restored).toBe("beacon.tower");
  expect(decideVisitorAction(policy, restored, { kind: "join" })).toEqual({
    ok: true,
    spaceId: "beacon.tower",
    transition: null,
  });
  const discontinuity = { ok: false, code: "discontinuous-history" };
  expect(replayVisitorTransition(restored, history[0]!)).toEqual(discontinuity);
  expect(replayVisitorTransition(restored, history[1]!)).toEqual(discontinuity);
});
