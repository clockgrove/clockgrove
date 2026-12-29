// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: Living passage, tool and reading rules depend on the acting player's hands and knowledge.
import { expect, it } from "vitest";
import { living } from "./living-lighthouse.js";

const hammer = "beacon.hammer";
const glass = "beacon.glass";
const desk = "beacon.desk";
const chest = "beacon.chest";

it("admits only an empty-handed walker without enabling weight rules", async () => {
  const world = await living((policy) => ({
    ...policy,
    spaces: policy.spaces.map((room) => ({
      ...room,
      exits: room.exits.map((exit) =>
        exit.name === "north" ? { ...exit, way: { emptyHanded: true } } : exit,
      ),
    })),
  }));
  await world.join("ada");
  const hand = (kind: string) =>
    world.act("ada", "visitor.mobility", { action: { kind, objectId: hammer } });
  const go = () => world.act("ada", "visitor.move", { exit: "north" });
  expect((await hand("pickup")).code).toBeUndefined();
  expect((await go()).refusal).toMatchObject({
    code: "state-condition",
    reason: "You must carry nothing to go that way.",
  });
  expect((await hand("drop")).code).toBeUndefined();
  expect((await go()).types).toContain("VisitorTransition");
});

it("requires the acting player's tool in hand and accepts either key to the same lock", async () => {
  const world = await living((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === desk
        ? { ...item, targetUses: ["strike"], visitorUses: ["strike"], heldToolUses: ["strike"] }
        : item.id === hammer || item.id === glass
          ? { ...item, toolUses: ["strike"] }
          : item,
    ),
    mobility: {
      ...policy.mobility!,
      archetypes: [...policy.mobility!.archetypes, { id: "beacon.glass-kind", mobility: "world" }],
    },
    fastenings: [
      {
        id: "lid",
        kind: "lock",
        on: { entityId: chest },
        withstands: 1,
        keyId: glass,
        alternateKeys: [hammer],
        sealed: true,
      },
    ],
  }));
  await world.join("ada");
  await world.join("bo");
  const strike = (toolId: string) =>
    world.act("ada", "visitor.use", { toolId, targetId: desk, use: "strike" });
  const open = () => world.act("ada", "visitor.unfasten", { target: chest });
  const hand = (kind: string, objectId: string) =>
    world.act("ada", "visitor.mobility", { action: { kind, objectId } });
  expect((await strike(hammer)).refusal).toMatchObject({
    code: "tool-unreachable",
    reason: "You need to hold the tool first.",
  });
  expect((await open()).code).toBe("fastened");
  await hand("pickup", hammer);
  expect((await strike(hammer)).types).toContain("visitor.use");
  expect((await world.act("bo", "visitor.unfasten", { target: chest })).code).toBe("fastened");
  expect((await open()).events).toContainEqual(
    expect.objectContaining({ payload: expect.objectContaining({ toolId: hammer }) }),
  );
  expect((await world.act("ada", "visitor.fasten", { target: chest })).code).toBeUndefined();
  await hand("drop", hammer);
  expect((await hand("pickup", glass)).code).toBeUndefined();
  expect((await strike(glass)).types).toContain("visitor.use");
  expect((await open()).events).toContainEqual(
    expect.objectContaining({ payload: expect.objectContaining({ toolId: glass }) }),
  );
});

it("teaches one unknown lesson per reading in declaration order for each reader", async () => {
  const world = await living((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === chest ? { ...item, oneLessonPerRead: true } : item,
    ),
    knowHow: ["zinc", "brass"].map((id) => ({
      id,
      name: id,
      opens: [{ use: "open", targetId: desk }],
      readIn: [chest],
    })),
  }));
  await world.join("ada");
  await world.join("bo");
  const read = (who: "ada" | "bo") =>
    world.act(who, "visitor.commons", { action: { kind: "read", objectId: chest } });
  expect(await read("ada")).toMatchObject({ learned: ["zinc"] });
  expect(await read("ada")).toMatchObject({ learned: ["brass"] });
  expect((await read("ada")).code).toBe("already-known");
  expect(await read("bo")).toMatchObject({ learned: ["zinc"] });
});
