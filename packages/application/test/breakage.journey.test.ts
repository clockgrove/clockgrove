// test-tier: 0
// test-seconds: 3
// test-claim: The private chair and gallery recordings play through live visitor commands.
//   The journal reproduces every step, including the warning, falling supports and witnesses.
import { expect, it } from "vitest";
import {
  buildingSource,
  chairFacts,
  chairInputs,
  collapseInputs,
} from "../../simulator/test/damage-inputs.js";
import { living } from "./living-lighthouse.js";

it("plays the chair witness inputs, then makes the pieces available to mend a desk", async () => {
  const world = await living(
    (policy) => ({ ...policy, game: { visitors: { maximum: 2 } } }),
    chairFacts,
  );
  await world.join("ada");
  await world.join("bo");
  for (const action of chairInputs) {
    const result =
      action.kind === "pickup"
        ? await world.play(["ada", action])
        : await world.act("ada", "visitor.use", { damage: action });
    expect(result.refusal).toBeUndefined();
  }
  expect(world.thing("beacon.chair")?.damage?.step).toBe("cracked");
  const broke = await world.act("ada", "visitor.use", { damage: chairInputs[1] });
  expect(broke.refusal).toBeUndefined();
  expect(world.thing("beacon.chair")).toBeUndefined();
  expect(world.thing("beacon.chair.piece-1")?.physics?.mass).toBe(2400);
  expect(broke.perceived.some(([, type]) => type === "visitor.use")).toBe(true);
  const mend = {
    kind: "mend",
    toolId: "beacon.hammer",
    targetId: "beacon.desk",
    materialId: "beacon.chair.piece-1",
  };
  expect((await world.act("ada", "visitor.use", { damage: mend })).refusal).toBeUndefined();
  expect(world.thing(mend.targetId)?.damage).toMatchObject({ mended: true, mass: 32400 });
  expect(world.thing(mend.materialId)).toBeUndefined();
});

it("plays the p3 recording through the warning and the gallery collapse", async () => {
  const source = await buildingSource();
  const world = await living((policy) => policy, [], {}, undefined, undefined, source);
  await world.join("ana");
  await world.join("bo");
  const [pickup, first, second, third] = collapseInputs;
  expect((await world.play(["ana", pickup])).refusal).toBeUndefined();
  expect((await world.act("ana", "visitor.use", { damage: first })).refusal).toBeUndefined();
  const warning = await world.act("ana", "visitor.use", { damage: second });
  expect(warning.code).toBe("confirmation-required");
  expect(world.thing("beacon.p3")?.damage?.step).toBe("cracked");
  const fell = await world.act("ana", "visitor.use", {
    damage: third,
    confirmCommandId: warning.commandId,
  });
  expect(fell.refusal).toBeUndefined();
  const cause = fell.events[0]!.eventId;
  expect(world.thing("beacon.p3")).toBeUndefined();
  expect(world.thing("beacon.g")?.spaceId).toBe("beacon.gallery");
  const falls = fell.events.flatMap(({ payload }) => {
    const { notice } = payload as {
      notice?: { change: { how: string; objectId: string; cause: string } };
    };
    if (notice?.change.how !== "collapse") return [];
    expect(notice.change.cause).toBe(cause);
    const id = notice.change.objectId;
    expect(world.thing(id)).toMatchObject({ spaceId: "beacon.hall", damage: { fallen: cause } });
    return id.slice("beacon.".length);
  });
  expect(falls).toEqual([
    "b",
    "a",
    "f",
    "q1",
    "q2",
    "w1",
    "w2",
    "w3",
    "w4",
    "w5",
    "w6",
    "d",
    "c",
    "t",
    "x1",
    "x2",
    "x3",
    "x4",
    "xd",
  ]);
});
