// test-tier: 0
// test-seconds: 1
// test-claim: Forced fastenings and anonymous tracks survive replay, visible locally until weather or time erases tracks.
import type { SpaceId } from "@clockgrove/contracts";
import { lookAsVisitor } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { living } from "./living-lighthouse.js";

const hall = "beacon.hall" as SpaceId;
const gallery = "beacon.gallery" as SpaceId;

it("shows a second visitor the force marks on the lid and both faces of the door", async () => {
  const world = await living((policy) => ({
    ...policy,
    fastenings: [
      { id: "lid", kind: "latch", on: { entityId: "beacon.chest" }, withstands: 1 },
      { id: "door", kind: "latch", on: { spaceId: hall, exit: "north" }, withstands: 1 },
    ],
  }));
  await world.join("ada");
  await world.join("bo");
  const examine = () => world.act("bo", "visitor.examine", { target: "beacon.chest" });
  const marks = "The fastening bears marks of force.";
  expect(await examine()).toMatchObject({ examined: { text: expect.not.stringContaining(marks) } });
  for (const target of ["beacon.chest", "north"])
    expect((await world.act("ada", "visitor.force", { target })).refusal).toBeUndefined();
  expect(await examine()).toMatchObject({ examined: { text: expect.stringContaining(marks) } });
  for (const room of [hall, gallery])
    expect(lookAsVisitor(world.policy, room, world.state())).toMatchObject({
      description: expect.stringContaining(marks),
    });
});

it("replays tracks at both ends, washes exposed ground and ages covered ground", async () => {
  const world = await living(
    (policy) => policy,
    [
      { subject: hall, fact: "footing", value: "soft" },
      { subject: gallery, fact: "footing", value: "soft" },
      { subject: gallery, fact: "sky", value: "covered" },
      { subject: "visitor", fact: "height", value: "tall" },
    ],
  );
  await world.join("ada");
  const look = (room: SpaceId) => lookAsVisitor(world.policy, room, world.state());
  expect(world.state().footprints).toBeUndefined();
  const at = world.now();
  expect((await world.act("ada", "visitor.move", { exit: "north" })).refusal).toBeUndefined();
  expect(world.state().footprints).toEqual([
    { spaceId: hall, exit: "north", direction: "toward", size: "large", at },
    { spaceId: gallery, exit: "south", direction: "from", size: "large", covered: true, at },
  ]);
  expect(look(hall)).toMatchObject({
    description: expect.stringContaining("large footprints leads toward north."),
  });
  expect(look(gallery)).toMatchObject({
    description: expect.stringContaining("large footprints leads from south."),
  });
  expect(
    lookAsVisitor({ ...world.policy, bodySenses: ["touch"] }, hall, world.state()),
  ).toMatchObject({ description: "You cannot see." });
  const rain = async (rainIntensity: number) => {
    const changed = await world.act("ada", "world.weather.set", {
      schemaVersion: 2,
      rainIntensity,
    });
    expect(changed.refusal).toBeUndefined();
    expect(world.state().weather.rainIntensity).toBe(rainIntensity);
  };
  await rain(5000);
  expect(world.state().footprints?.map((item) => item.spaceId)).toEqual([gallery]);
  expect((await world.act("ada", "visitor.move", { exit: "south" })).refusal).toBeUndefined();
  expect(world.state().footprints).toEqual([
    {
      spaceId: gallery,
      exit: "south",
      direction: "toward",
      size: "large",
      covered: true,
      at: world.now(),
    },
  ]);
  await rain(0);
  expect(look(hall)).toMatchObject({ description: expect.not.stringContaining("footprints") });
  world.later(86_399_999n);
  expect(look(gallery)).toMatchObject({ description: expect.stringContaining("footprints") });
  world.later(1n);
  expect(look(gallery)).toMatchObject({ description: expect.not.stringContaining("footprints") });
});
