// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: Three visitors and a resident raise a frame, fit a fallen board and enter.
import { expect, it } from "vitest";
import { chairSource } from "../../simulator/test/damage-inputs.js";
import { living } from "./living-lighthouse.js";

it("raises a frame with four after a refused lift and an unsupported fall", async () => {
  const build = { site: "beacon.hall", interior: "beacon.gallery" };
  const footing = "beacon.desk";
  const post = "beacon.hammer";
  const beam = "beacon.chair";
  const board = "beacon.glass";
  const world = await living(
    await chairSource(
      {
        visitors: { maximum: 3 },
        structure: [
          { id: footing, part: "floor", bears: 20000 },
          { id: post, part: "post", restsOn: [footing], bears: 10000, build },
          { id: beam, part: "beam", restsOn: [post], bears: 1000, build },
          { id: board, part: "panel", restsOn: [beam], bears: 0, build },
        ],
      },
      [
        { subject: footing, fact: "condition", value: "whole", status: "confirmed" },
        { subject: footing, fact: "material", value: "iron", status: "confirmed" },
        { subject: beam, fact: "people", value: 4, status: "confirmed" },
        { subject: board, fact: "material", value: "wood", status: "confirmed" },
      ],
      (item) =>
        item.id === "beacon.master"
          ? { ...item, manner: { heeds: ["take", "drop", "lift"] } }
          : item,
      true,
    ),
  );
  for (const who of ["ada", "bo", "cal"] as const) await world.join(who);
  const enter = () => world.act("ada", "visitor.move", { exit: "north" });
  const move = (kind: string, objectId: string) =>
    world.act("ada", "visitor.mobility", { action: { kind, objectId } });
  const place = async (objectId: string, unsupported = false) => {
    expect((await move("pickup", objectId)).refusal).toBeUndefined();
    let drop = await move("drop", objectId);
    if (unsupported) {
      expect(drop.refusal).toMatchObject({
        code: "confirmation-required",
        reason: "This will bring down Glass.",
      });
      drop = await world.act("ada", "visitor.mobility", {
        action: { kind: "drop", objectId },
        confirmCommandId: drop.commandId,
      });
    }
    expect(drop.refusal).toBeUndefined();
    return drop.events[0]!.eventId;
  };
  expect((await enter()).code).toBe("fastened");
  const cause = await place(board, true);
  expect(world.thing(board)?.damage?.fallen).toBe(cause);
  expect((await move("pickup", beam)).code).toBe("too-much");
  const ask = (personId: string) =>
    world.act("ada", "visitor.commons", { action: { kind: "lift", personId, objectId: beam } });
  const raise = async (unsupported = false) => {
    for (const [who, id] of [
      ["bo", "visitor-person-2"],
      ["cal", "visitor-person-3"],
    ] as const) {
      expect((await ask(id)).refusal).toBeUndefined();
      expect(
        (
          await world.act(who, "visitor.commons", {
            action: { kind: "accept", personId: "visitor-person-1", help: "lift", objectId: beam },
          })
        ).refusal,
      ).toBeUndefined();
    }
    expect(world.state().lifts?.[0]?.up).toBe(false);
    expect((await ask("beacon.master")).types).toContain("lift.raised");
    expect(world.state().lifts?.[0]?.bearers).toHaveLength(4);
    const action = { kind: "let-go" };
    let down = await world.act("ada", "visitor.commons", { action });
    if (unsupported) {
      expect(down.refusal).toMatchObject({
        code: "confirmation-required",
        reason: "This will bring down Chair.",
      });
      down = await world.act("ada", "visitor.commons", {
        action,
        confirmCommandId: down.commandId,
      });
    }
    expect(down.types).toContain("lift.set-down");
    return down.events.find((event) => event.type === "lift.set-down")!.eventId;
  };
  const unsupported = await raise(true);
  expect(world.thing(beam)?.damage?.fallen).toBe(unsupported);
  for (const kind of ["take", "drop"]) {
    const done = await world.act("ada", "visitor.ask", {
      characterId: "beacon.master",
      action: { kind, objectId: post },
    });
    expect(done.refusal).toBeUndefined();
  }
  await raise();
  expect(world.thing(beam)?.damage?.fallen).toBeUndefined();
  expect((await enter()).code).toBe("fastened");
  const go = (toSpaceId: string) =>
    world.act("beacon.pilot", "character.go", { toSpaceId, reason: "Inspect the frame." });
  expect((await go(build.site)).types).toContain("character.arrived");
  expect((await go(build.interior)).code).toBe("precondition-failed");
  await place(board);
  expect((await go(build.interior)).types).toContain("character.arrived");
  expect(world.thing("beacon.pilot")?.spaceId).toBe(build.interior);
  expect(world.thing(board)?.damage?.fallen).toBeUndefined();
  expect((await enter()).refusal).toBeUndefined();
  expect(world.body("ada")?.spaceId).toBe("beacon.gallery");
  const action = { kind: "pickup", objectId: post };
  const warning = await world.act("bo", "visitor.mobility", { action });
  expect(warning.refusal).toMatchObject({
    code: "confirmation-required",
    reason: "This will bring down Chair, Glass.",
  });
  const removed = await world.act("bo", "visitor.mobility", {
    action,
    confirmCommandId: warning.commandId,
  });
  expect(removed.refusal).toBeUndefined();
  for (const id of [beam, board])
    expect(world.thing(id)?.damage?.fallen).toBe(removed.events[0]!.eventId);
  expect((await world.act("ada", "visitor.move", { exit: "south" })).refusal).toBeUndefined();
  expect((await enter()).code).toBe("fastened");
});
