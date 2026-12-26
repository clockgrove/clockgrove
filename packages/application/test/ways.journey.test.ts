// test-tier: 0
// test-seconds: 3
// test-claim: Pry up a floor, hear and see through it, lay a load-limited ramp, lead a dog and block the span with a cart.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { emptyVisitorSenses, heardStandingSounds, visitorDark } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { lighthouseSource } from "../../simulator/test/fixtures/winnability.js";
import { living } from "./living-lighthouse.js";

it("opens a floor, builds a ramp for a dog and tips a cart across it", async () => {
  const first = "beacon.axe-01",
    second = "beacon.chair",
    cart = "beacon.chest",
    dog = "beacon.master";
  const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
  const hall = "beacon.hall",
    store = decodeOpaqueId("beacon.store", "SpaceId");
  const source = await lighthouseSource((policy) => ({
    ...policy,
    carrying: true,
    entities: policy.entities.map((item) => ({
      ...item,
      name:
        item.id === dog
          ? "Dog"
          : item.id === first
            ? "Oak board"
            : item.id === second
              ? "Ash board"
              : item.id === cart
                ? "Cart"
                : item.name,
      ...(item.id === hammer && { toolUses: ["pry", "strike"] }),
    })),
    spaces: policy.spaces.map(({ denyEntry: _closed, ...room }) => ({
      ...room,
      ...(room.id === hall && { lights: [store] }),
      ...(room.id === store && { dark: true }),
      exits: room.exits.map((exit) => ({
        ...exit,
        ...(exit.name === "west" && { lit: true }),
        ...(exit.name === "east" && { way: { covers: [first, second] } }),
        ...(exit.name === "north" && { way: { gapMm: 2000 } }),
        ...(exit.name === "up" && { way: { climb: true } }),
      })),
    })),
    mobility: {
      ...policy.mobility!,
      archetypes: [
        { id: "beacon.glass-kind", mobility: "world" },
        ...policy.mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" || kind.id === "beacon.chair-kind"
            ? { ...kind, mobility: "world" }
            : kind,
        ),
      ],
    },
    standingSounds: [
      {
        id: "wind",
        spaceId: hall,
        radius: 1,
        description: "Wind",
        stopped: "Still",
        returned: "Wind again",
      },
    ],
  }));
  source.manifest.facts = [
    [first, "bears", 4000],
    [first, "mass", 2000],
    [first, "spanMm", 1000],
    [second, "bears", 3000],
    [second, "mass", 2000],
    [second, "spanMm", 1000],
    [cart, "bears", 200000],
    [cart, "mass", 40000],
    [cart, "moves", "rolled"],
    [cart, "people", 1],
    [cart, "propulsion", "pull"],
    [cart, "riderMass", 70000],
    [cart, "runsOn", ["road"]],
    ["beacon.glass", "mass", 1],
    [hall, "ground", "road"],
    [hammer, "mass", 3000],
    [hammer, "serves", "lead"],
    ["beacon.keeper-kind", "hands", 0],
    ["beacon.keeper-kind", "led", "comes"],
  ].map(([subject, fact, value]) => ({ subject, fact, value, status: "confirmed" }));
  const world = await living(source);
  const act = (type: string, payload: object) => world.act("ada", "visitor." + type, payload);
  const hand = (kind: string, objectId: string) => act("mobility", { action: { kind, objectId } });
  const move = (exit: string) => act("move", { exit });
  const brace = (objectId: string) => act("brace", { objectId, exit: "north" });
  const ok = async (result: ReturnType<typeof act>) => {
    const answer = await result;
    expect(answer.refusal).toBeUndefined();
    return answer.events;
  };
  const senses = () => [
    visitorDark(world.policy, store, world.state(), { ...emptyVisitorSenses, burning: [hammer] }),
    heardStandingSounds(world.policy, store, new Set(), world.state()).map((s) => s.exit),
  ];
  await ok(world.join("ada"));
  await ok(hand("pickup", hammer));
  expect(senses()).toEqual([true, []]);
  expect((await move("east")).code).toBe("fastened");
  const forced = await ok(act("force", { target: "east", toolId: hammer }));
  expect(forced[0]?.payload).toMatchObject({ outcome: "forced", displaced: [first, second] });
  expect(senses()).toEqual([false, ["west"]]);
  await ok(move("east"));
  await ok(move("west"));
  await ok(hand("pickup", first));
  await ok(brace(first));
  expect((await move("north")).code).toBe("fastened");
  await ok(hand("pickup", second));
  await ok(brace(second));
  expect(world.state().fastenings?.braces.map((b) => b.support)).toEqual([
    { spanMm: 1000, bears: 4000 },
    { spanMm: 1000, bears: 3000 },
  ]);
  await ok(hand("pickup", second));
  expect((await move("north")).code).toBe("fastened");
  await ok(brace(second));
  await ok(hand("pickup", "beacon.glass"));
  expect((await move("north")).code).toBe("too-heavy-for-way");
  await ok(hand("drop", "beacon.glass"));
  await ok(act("use", { use: "lead", toolId: hammer, targetId: dog }));
  await ok(move("north"));
  expect(world.thing(dog)?.spaceId).toBe("beacon.gallery");
  expect((await move("up")).code).toBe("will-not-climb");
  await ok(move("south"));
  await ok(brace(cart));
  expect((await move("north")).code).toBe("fastened");
});
