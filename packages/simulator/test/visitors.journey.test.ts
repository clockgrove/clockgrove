import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import { fixedPoint, validateWorldState, type WorldEntity } from "@clockgrove/domain";
import {
  decideVisitorAction,
  decideVisitorMobility,
  decideVisitorUse,
  lookAsVisitor,
  type MobilityAction,
  type MobilityState,
  replayVisitorTransition,
  replayVisitorUse,
  type VisitorTransition,
  visitorInventory,
} from "@clockgrove/kernel";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { type FixtureSource, type Json, sha256Hex } from "./fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "./fixtures/visitor-world.js";

async function lighthouse(source: FixtureSource) {
  const ports = { sha256: sha256Hex };
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const validated = await validateWorldPack(source, createSimulatorPackPorts(ports));
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  return { policy: { ...policy, spaceDefinitions: validated.value.spaces }, seeded: seeded.value };
}

it("walks the seeded lighthouse route, refuses the private store and resumes at the replayed anchor", async () => {
  const { policy, seeded } = await lighthouse(await buildVisitorWorldSource());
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
  const occupants = seeded.bundle.state.entities.map(({ objectId, spaceId }) => {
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

  const state = seeded.bundle.state;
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

it("moves only accessible lighthouse objects under inherited limits and character acceptance", async () => {
  const source = await buildVisitorWorldSource();
  const path = "policies/visitors.json";
  const original = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const mobility = original.mobility!;
  const bytes = encodeResource({
    ...original,
    mobility: {
      ...mobility,
      archetypes: mobility.archetypes.map((item) =>
        item.container ? { ...item, mobility: "world" } : item,
      ),
      bindings: [
        ...mobility.bindings,
        {
          scopeType: "object",
          scopeId: "beacon.hammer",
          policyId: "hammer",
          policyVersion: "2",
          rules: { drop: "allow" },
        },
      ],
    },
  });
  source.resources[path] = bytes;
  source.manifest.policies.find((entry: { path: string }) => entry.path === path).sha256 =
    await sha256Hex(bytes);
  const { policy, seeded } = await lighthouse(source);
  let current: MobilityState = { state: seeded.bundle.state, possessions: [] };
  const personaId = decodeOpaqueId("bob", "WorldPersonaId");
  let spaceId = decodeOpaqueId("beacon.hall", "SpaceId");
  const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
  const chair = decodeOpaqueId("beacon.chair", "ObjectId");
  const chest = decodeOpaqueId("beacon.chest", "ObjectId");
  const decide = (action: MobilityAction, installed = policy) =>
    decideVisitorMobility(
      installed,
      current,
      { personaId, spaceId, roles: ["visitor"], presentPersonas: [] },
      action,
    );
  function apply(action: MobilityAction) {
    const result = decide(action);
    if (!result.ok) throw new Error(result.reason);
    current = result;
    if (action.kind === "crossSpace") spaceId = action.spaceId;
  }
  function cross(exit: string): MobilityAction {
    const route = decideVisitorAction(policy, spaceId, { kind: "move", exit });
    if (!route.ok) throw new Error(route.reason);
    return {
      kind: "crossSpace",
      spaceId: route.spaceId,
      frameId: decodeOpaqueId(route.spaceId, "SpatialFrameId"),
    };
  }
  function loose() {
    const view = lookAsVisitor(policy, spaceId, current.state, current.possessions);
    if (!view.ok) throw new Error(view.reason);
    return view.entities.map((entity) => entity.id);
  }
  expect(
    decide({ kind: "pickup", objectId: decodeOpaqueId("beacon.desk", "ObjectId") }),
  ).toMatchObject({ ok: false, code: "anchored" });
  apply({ kind: "pickup", objectId: hammer });
  apply({ kind: "pickup", objectId: chair });
  expect(visitorInventory(current.possessions, personaId)).toEqual([
    "beacon.chair",
    "beacon.hammer",
  ]);
  apply({ kind: "placeInContainer", objectId: chair, containerId: chest });
  apply({ kind: "pickup", objectId: chest });
  expect(decide(cross("north"))).toMatchObject({
    ok: false,
    code: "space-only",
    objectIds: ["beacon.chest", "beacon.hammer", "beacon.chair"],
  });
  apply({ kind: "removeFromContainer", objectId: chair, containerId: chest });
  apply({ kind: "drop", objectId: chest });
  apply({ kind: "drop", objectId: chair });
  // Exercise the same placements under a stricter installed pack.
  for (const [room, version, ancestor] of [
    ["beacon.hall", 1, "beacon.tower"],
    ["beacon.gallery", 2, "beacon.store"],
  ] as const) {
    const entry = source.manifest.spaces.find((item: Json) => item.id === room);
    const space = decodeResource(source.resources[entry.path]!, entry.path) as Json;
    const id = "beacon.landing";
    const resource = encodeResource({ ...space, parent: { id, version } });
    source.resources[entry.path] = resource;
    entry.sha256 = await sha256Hex(resource);
    const path = `spaces/landing-${version}.json`;
    const frameId = `landing-${version}`;
    const landing = encodeResource({
      ...space,
      id,
      version,
      parent: { id: ancestor, version: 1 },
      frame: { ...space.frame, frameId },
      regions: [{ ...space.regions[0], frameId, regionId: frameId }],
    });
    source.resources[path] = landing;
    source.manifest.spaces.push({ id, version, path, sha256: await sha256Hex(landing) });
  }
  source.manifest.expectedSeedProjectionHash =
    "e17c9ed94b54194b2e627def9772d597262c73e2eb44bbafc83b61a92e5a0910";
  const restricted = encodeResource({
    ...original,
    mobility: {
      ...mobility,
      bindings: [
        ...mobility.bindings,
        {
          scopeType: "space",
          scopeId: "beacon.store",
          policyId: "stores",
          policyVersion: "4",
          rules: { crossSpace: "deny" },
        },
        {
          scopeType: "archetype",
          scopeId: "beacon.chest-kind",
          policyId: "sealed",
          policyVersion: "5",
          rules: { placeInContainer: "deny" },
        },
        {
          scopeType: "object",
          scopeId: "beacon.chest",
          policyId: "locked",
          policyVersion: "6",
          rules: { removeFromContainer: "deny" },
        },
      ],
    },
  });
  source.resources[path] = restricted;
  source.manifest.policies.find((entry: Json) => entry.path === path).sha256 =
    await sha256Hex(restricted);
  const strict = (await lighthouse(source)).policy;
  expect(decide({ kind: "drop", objectId: hammer }, strict)).toMatchObject({
    ok: false,
    reason: "Visitors cannot drop carried objects here under private-lantern-room@3.",
  });
  expect(decide(cross("north"), strict)).toMatchObject({
    ok: false,
    reason: "Visitors cannot carry objects between rooms here under stores@4.",
    versions: [
      { policyVersion: "1" },
      { scopeId: "beacon.tower", policyVersion: "3" },
      { scopeId: "beacon.store", policyVersion: "4" },
    ],
  });
  const chestDenial = {
    ok: false,
    code: "policy-denied",
    objectIds: ["beacon.hammer"],
    versions: [
      { policyVersion: "1" },
      { policyVersion: "3" },
      { policyId: "sealed", policyVersion: "5" },
      { policyId: "locked", policyVersion: "6" },
    ],
  };
  const place = { kind: "placeInContainer", objectId: hammer, containerId: chest } as const;
  expect(decide(place, strict)).toMatchObject({
    ...chestDenial,
    reason: "Visitors cannot put objects in containers here under sealed@5.",
  });
  apply(place);
  expect(decide({ ...place, kind: "removeFromContainer" }, strict)).toMatchObject({
    ...chestDenial,
    reason: "Visitors cannot take objects out of containers here under locked@6.",
  });
  expect(current.state.entities.find((e) => e.objectId === hammer)?.containment).toEqual({
    kind: "object",
    capacity: 1,
    containerId: "beacon.chest",
  });
  expect(visitorInventory(current.possessions, personaId)).toEqual([]);
  expect(loose()).toEqual([
    "beacon.master",
    "beacon.larder",
    "beacon.cistern",
    "beacon.desk",
    "beacon.chair",
    "beacon.chest",
    "beacon.axe-01",
  ]);
  expect(decide({ kind: "pickup", objectId: hammer })).toMatchObject({
    ok: false,
    code: "wrong-placement",
  });
  apply({ kind: "removeFromContainer", objectId: hammer, containerId: chest });
  const axe = decodeOpaqueId("beacon.axe-01", "ObjectId");
  apply({ kind: "pickup", objectId: axe });
  apply({
    kind: "give",
    objectId: axe,
    recipient: { kind: "character", objectId: decodeOpaqueId("beacon.master", "ObjectId") },
  });
  expect(current.possessions).toEqual([
    { objectId: "beacon.hammer", holder: { kind: "persona", personaId: "bob" } },
    { objectId: "beacon.axe-01", holder: { kind: "character", objectId: "beacon.master" } },
  ]);
  expect(decide({ kind: "pickup", objectId: axe })).toMatchObject({
    ok: false,
    code: "wrong-placement",
  });
  const before = current.state;
  const pose = before.entities.find((e) => e.objectId === hammer)!.pose;
  const route = {
    movementId: "hammer-route",
    frameId: pose.frameId,
    frameVersion: pose.frameVersion,
    destination: { kind: "pose", pose },
    anchorPath: [],
    initialInside: [],
    exitedAtStart: [],
    emitted: [],
    segment: {
      waypoints: [pose.coordinates],
      startTime: before.simulationTime,
      speed: { kind: "constant-units-per-second", unitsPerSecond: fixedPoint(1n) },
    },
  } as const;
  function setup(item: Partial<WorldEntity>, actor: Partial<WorldEntity> = {}) {
    const entities = before.entities.map((e) =>
      e.objectId === hammer
        ? { ...e, ...item }
        : e.objectId === "beacon.master"
          ? { ...e, ...actor }
          : e,
    );
    current = { ...current, state: { ...before, entities } };
    validateWorldState(current.state);
  }
  const blocked = { ok: false, code: "invalid-crossing", objectIds: ["beacon.hammer"] };
  setup({ movement: { ...route, status: "active" } });
  expect(decide(cross("north"))).toMatchObject(blocked);
  setup({}, { selectedAction: { kind: "investigate", targetObjectId: hammer } });
  expect(decide(cross("north"))).toMatchObject(blocked);
  setup({ shelter: { rainProtection: 1 } }, { locationId: hammer });
  expect(decide(cross("north"))).toMatchObject(blocked);
  setup({ movement: { ...route, status: "completed", endedAt: before.simulationTime } });
  apply(cross("north"));
  validateWorldState(current.state);
  expect(current.state.entities.find((e) => e.objectId === hammer)?.movement).toBeUndefined();
  expect(current.state.entities.find((e) => e.objectId === hammer)).toMatchObject({
    spaceId: "beacon.gallery",
    pose: { frameId: "beacon.gallery" },
  });
  expect(loose()).toEqual(["beacon.pilot"]);
  expect(
    decide({
      kind: "give",
      objectId: hammer,
      recipient: { kind: "character", objectId: decodeOpaqueId("beacon.pilot", "ObjectId") },
    }),
  ).toMatchObject({ ok: false, code: "gift-refused" });
  apply(cross("up"));
  expect(decide({ kind: "drop", objectId: hammer })).toEqual({
    ok: false,
    code: "policy-denied",
    reason: "Visitors cannot drop carried objects here under private-lantern-room@3.",
    objectIds: ["beacon.hammer"],
    versions: [
      {
        scopeType: "world",
        scopeId: "clockgrove.visitor-world",
        policyId: "lighthouse",
        policyVersion: "1",
      },
      {
        scopeType: "space",
        scopeId: "beacon.tower",
        policyId: "private-lantern-room",
        policyVersion: "3",
      },
      { scopeType: "object", scopeId: "beacon.hammer", policyId: "hammer", policyVersion: "2" },
    ],
  });
  apply(cross("down"));
  apply({ kind: "drop", objectId: hammer });
  expect(loose()).toEqual(["beacon.pilot", "beacon.hammer"]);
});

it("settles reachable and carried tools from physics and replays the recorded condition", async () => {
  const { policy, seeded } = await lighthouse(await buildVisitorWorldSource());
  const spaceId = decodeOpaqueId("beacon.hall", "SpaceId");
  const personaId = decodeOpaqueId("bob", "WorldPersonaId");
  const toolId = decodeOpaqueId("beacon.hammer", "ObjectId");
  const targetId = decodeOpaqueId("beacon.desk", "ObjectId");
  const glass = decodeOpaqueId("beacon.chair", "ObjectId");
  const verbs = ["strike", "pry", "open", "consume"] as const;
  const installed = {
    ...policy,
    entities: policy.entities.map((entity) => {
      if (entity.id === toolId) return { ...entity, toolUses: verbs };
      if (entity.id === targetId || entity.id === glass)
        return { ...entity, targetUses: verbs, visitorUses: verbs };
      return entity;
    }),
  };
  const state = {
    ...seeded.bundle.state,
    entities: seeded.bundle.state.entities.map((entity) => {
      const id = entity.objectId;
      if (![toolId, targetId, glass].includes(id)) return entity;
      const physics = {
        shape: "box" as const,
        movable: id !== targetId,
        mass: id === toolId ? 500 : 1000,
        material: id === toolId ? "steel" : id === glass ? "glass" : "wood",
        breakable: id === glass,
      };
      return { ...entity, physics };
    }),
  };
  const current: MobilityState = { state, possessions: [] };
  const visitor = { personaId, spaceId };
  function use(verb: string, world = current, target = targetId) {
    const result = decideVisitorUse(installed, world, visitor, {
      use: verb,
      toolId,
      targetId: target,
    });
    if (!result.ok) throw new Error(result.reason);
    return result;
  }
  expect(use("pry").transition.condition).toEqual({ mark: 2 });
  const lighter = state.entities.map((entity) =>
    entity.objectId === toolId && entity.physics
      ? { ...entity, physics: { ...entity.physics, mass: 200 } }
      : entity,
  );
  expect(
    use("strike", { ...current, state: { ...state, entities: lighter } }).transition.condition,
  ).toEqual({ mark: 2 });
  const hit = use("strike");
  expect(hit.transition).toEqual({
    ...visitor,
    toolId,
    targetId,
    use: "strike",
    condition: { mark: 3 },
  });
  expect(use("strike")).toEqual(hit);
  const replayed = replayVisitorUse(state, hit.transition);
  expect(replayed).toEqual(hit.state);
  const view = lookAsVisitor(installed, spaceId, replayed);
  if (!view.ok) throw new Error(view.reason);
  expect(view.entities.find(({ id }) => id === targetId)?.description).toBe(
    "A chart desk bolted to the floor. It bears a deep mark.",
  );
  expect(use("pry", { ...current, state: replayed }).transition.condition).toEqual({ mark: 3 });
  expect(use("open").transition.condition).toEqual({ opened: true });
  expect(use("consume").transition.condition).toEqual({ consumed: true });
  const pickup = decideVisitorMobility(
    installed,
    current,
    { ...visitor, roles: ["visitor"], presentPersonas: [] },
    { kind: "pickup", objectId: toolId },
  );
  if (!pickup.ok) throw new Error(pickup.reason);
  const broken = use("strike", pickup, glass);
  expect(broken.transition.condition).toEqual({ mark: 3, broken: true });
  expect(() => use("strike", { ...pickup, state: broken.state }, glass)).toThrow(
    "Broken or consumed objects cannot be used.",
  );
  const action = { toolId, targetId, use: "strike" };
  expect(
    decideVisitorUse(
      installed,
      pickup,
      { spaceId, personaId: decodeOpaqueId("ann", "WorldPersonaId") },
      action,
    ),
  ).toEqual({
    ok: false,
    code: "tool-unreachable",
    reason: "You need to carry the tool or have it within reach.",
  });
  const restrict = (targetUses: readonly "strike"[]) => ({
    ...installed,
    entities: installed.entities.map((item) =>
      item.id === targetId
        ? { id: item.id, name: item.name, description: item.description, targetUses }
        : item,
    ),
  });
  expect(decideVisitorUse(restrict([]), pickup, visitor, action)).toEqual({
    ok: false,
    code: "target-unsupported",
    reason: "The target does not support that use.",
  });
  expect(decideVisitorUse(restrict(["strike"]), pickup, visitor, action)).toEqual({
    ok: false,
    code: "policy-denied",
    reason: "Visitors may not use the target that way.",
  });
  expect(() => use("paint")).toThrow("That use is not supported.");
});
