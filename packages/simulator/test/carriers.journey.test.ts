// test-tier: 0
// test-seconds: 1
// test-claim: A pack's loaded cart takes four travellers across three places in shared turns and tips across the fourth.
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAction,
  type PlayableGameSession,
  seedGenesis,
} from "../src/index.js";
import { ordinarySnapshot } from "../src/private-game.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

const cart = decodeOpaqueId("beacon.chest", "ObjectId");
const load = decodeOpaqueId("beacon.axe-01", "ObjectId");
const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);

async function road(propulsion: string) {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    carrying: true,
    game: { visitors: { maximum: 4 } },
    spaces: policy.spaces.map(({ denyEntry: _closed, ...space }) => ({
      ...space,
      exits: [
        ...space.exits,
        ...(space.id === "beacon.tower" ? [{ name: "out", to: "beacon.store" }] : []),
      ].map((exit) => ({ ...exit, way: { width: "wide" } })),
    })),
    mobility: {
      ...policy.mobility!,
      archetypes: policy.mobility!.archetypes.map((kind) =>
        kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
      ),
    },
  }));
  source.manifest.facts = [
    [load, "mass", 5000],
    [cart, "bears", 215000],
    [cart, "mass", 40000],
    [cart, "material", "oak"],
    [cart, "moves", "rolled"],
    [cart, "propulsion", propulsion],
    [cart, "riderMass", 70000],
    [cart, "runsOn", ["road"]],
    [cart, "seats", 3],
    ["beacon.gallery", "ground", "road"],
    ["beacon.hall", "ground", "road"],
    [hammer, "mass", 3000],
    [hammer, "material", "iron"],
    ["beacon.store", "ground", "sea"],
    ["beacon.tower", "ground", "road"],
  ].map(([subject, fact, value]) => ({ subject, fact, value, status: "confirmed" }));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const path = "policies/visitors.json";
  const policy = {
    ...parseVisitorPolicy(decodeResource(source.resources[path]!, path)),
    spaceDefinitions: validated.value.spaces,
    facts: validated.value.facts!,
  };
  let serial = 0;
  const issuer = { issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }) };
  const world = createPrivateGameWorld({ state: seeded.value.bundle.state, policy }, issuer);
  const leader = world.start(issuer);
  const join = () => {
    const joined = world.join(issuer, leader);
    if (!joined.ok) throw new Error(joined.refusal.reason);
    return joined.session;
  };
  return { leader, join, world, issuer };
}
function play(session: PlayableGameSession, act: GameAction) {
  const answer = session.act(act);
  if (answer.refusal) throw new Error(`${act.kind}: ${answer.refusal.reason}`);
  return answer;
}
const snapshot = (session: PlayableGameSession) => ordinarySnapshot(session.snapshot());
it("draws a loaded cart through three places and tips it to block the fourth", async () => {
  const { leader, join, world, issuer } = await road("pull");
  const riders = [join(), join(), join()];
  const passenger = riders[0]!;
  play(leader, { kind: "claim", objectId: cart });
  play(leader, { kind: "pickup", objectId: load });
  play(leader, { kind: "put", objectId: load, containerId: cart });
  play(passenger, { kind: "pickup", objectId: hammer });
  for (const rider of riders) play(rider, { kind: "board", objectId: cart });
  expect(leader.act({ kind: "board", objectId: cart }).refusal?.code).toBe("too-much");
  const draw = { kind: "pull", objectId: cart, exit: "north" } as const;
  const before = leader.standing().turns;
  expect(leader.act(draw).refusal?.code).toBe("too-much");
  expect(leader.standing().turns).toBe(before);
  for (const traveller of [leader, ...riders])
    expect(snapshot(traveller).spaceId).toBe("beacon.hall");
  play(passenger, { kind: "drop", objectId: hammer });
  play(leader, { kind: "pickup", objectId: hammer });
  for (const [exit, place] of [
    ["north", "beacon.gallery"],
    ["up", "beacon.tower"],
  ] as const) {
    const turn = leader.standing().turns;
    play(leader, { ...draw, exit });
    expect(leader.standing().turns).toBe(turn + 1);
    for (const traveller of [leader, ...riders]) expect(snapshot(traveller).spaceId).toBe(place);
    const entity = (id: string) => snapshot(leader).state.entities.find((e) => e.objectId === id);
    expect(entity(cart)?.spaceId).toBe(place);
    expect(entity(load)).toMatchObject({ spaceId: place, containment: { containerId: cart } });
    expect(entity(hammer)?.spaceId).toBe(place);
  }
  expect(leader.act({ ...draw, exit: "out" }).refusal?.code).toBe("no-footing");
  play(passenger, { kind: "disembark", objectId: cart });
  const tip = { kind: "tip", objectId: cart, exit: "out" } as const;
  expect(passenger.act(tip).refusal?.code).toBe("not-yours");
  expect(play(leader, tip).fastenings).toContainEqual(
    expect.objectContaining({ target: "out", condition: "braced" }),
  );
  const resumed = world.resume(issuer, leader.snapshot().journal);
  expect(snapshot(resumed.visitor("guest-3")!).spaceId).toBe("beacon.tower");
  const walk = { kind: "move", exit: "out" } as const;
  expect(passenger.act(walk).refusal?.code).toBe("fastened");
  expect(leader.act({ ...draw, exit: "down" }).refusal?.code).toBe("barred");
  for (let n = 0; n < 2; n++) play(leader, { kind: "hit", toolId: hammer, targetId: cart });
  expect(snapshot(leader).state.entities.some((e) => e.objectId === cart)).toBe(false);
  expect(
    snapshot(leader).state.entities.find((e) => e.objectId === load)?.containment?.containerId,
  ).toBeUndefined();
  play(passenger, walk);
  expect(snapshot(passenger).spaceId).toBe("beacon.store");
});
it.each(["row", "ride", "drive"] as const)(
  "requires a seated operator to %s and lets them leave",
  async (kind) => {
    const { leader } = await road(kind);
    const go = { kind, objectId: cart, exit: "north" };
    expect(leader.act({ ...go, kind: "pull" }).refusal?.code).toBe("policy-denied");
    expect(leader.act(go).refusal?.code).toBe("busy");
    play(leader, { kind: "board", objectId: cart });
    expect(leader.availableActions()).toContainEqual(go);
    play(leader, go);
    play(leader, { kind: "disembark", objectId: cart });
    play(leader, { kind: "move", exit: "south" });
    expect(snapshot(leader).spaceId).toBe("beacon.hall");
    expect(snapshot(leader).state.entities.find((e) => e.objectId === cart)?.spaceId).toBe(
      "beacon.gallery",
    );
  },
);

it("leaves the whole party in place if a passenger cannot take an item across", async () => {
  const { leader, join } = await road("pull");
  const first = join();
  const last = join();
  const chair = decodeOpaqueId("beacon.chair", "ObjectId");
  play(first, { kind: "pickup", objectId: hammer });
  play(last, { kind: "pickup", objectId: chair });
  for (const guest of [first, last]) play(guest, { kind: "board", objectId: cart });
  const draw = { kind: "pull", objectId: cart, exit: "north" } as const;
  const before = snapshot(leader);
  expect(leader.act(draw).refusal?.code).toBe("space-only");
  expect(snapshot(leader)).toEqual(before);
  for (const guest of [first, last]) expect(snapshot(guest).spaceId).toBe("beacon.hall");
  play(last, { kind: "drop", objectId: chair });
  play(leader, draw);
  expect(snapshot(first).state.entities.find((e) => e.objectId === hammer)?.spaceId).toBe(
    "beacon.gallery",
  );
});
