// test-tier: 1 (30s)
// test-seconds: 1
// test-claim: A living act requires projected rooms, sees what was built and can send a resident by its known name.
// test-reason: Starts a world.
import type { VisitorMap } from "@clockgrove/kernel";
import { expect, expectTypeOf, it } from "vitest";
import type { VisitorAct } from "../src/visitor/act.js";
import { living } from "./living-lighthouse.js";

it("examines a built room and sends the pilot by the name a visitor saw", async () => {
  expectTypeOf<VisitorMap["spaces"]>().not.toExtend<VisitorAct["policy"]["spaces"]>();
  expectTypeOf<VisitorMap["spaces"]>().not.toExtend<VisitorAct["installed"]["policy"]["spaces"]>();

  const lot = "beacon.store";
  const pilot = "beacon.pilot";
  const world = await living(
    (policy) => ({
      ...policy,
      spaces: policy.spaces.map((room) => ({
        ...room,
        exits: room.id === lot ? [] : room.exits.filter((exit) => exit.to !== lot),
      })),
      entities: policy.entities.map((one) =>
        one.id === pilot ? { ...one, manner: { heeds: ["go"] } } : one,
      ),
      commons: {
        builderRoles: ["builder"],
        residentRoles: ["builder"],
        claimable: ["beacon.gallery"],
        lots: [lot],
        materials: [],
        recipes: [],
        settings: [],
        quorum: 2,
      },
    }),
    [],
    { "visitor-person-1": ["builder"] },
  );
  for (const who of ["ada", "bo"] as const) {
    await world.join(who);
    expect((await world.act(who, "visitor.move", { exit: "north" })).refusal).toBeUndefined();
  }
  const build = (action: object) => world.act("ada", "visitor.commons", { action });
  expect((await build({ kind: "claim" })).refusal).toBeUndefined();
  const name = "Sail Loft";
  expect(
    (
      await build({
        kind: "build",
        name,
        description: "Canvas covers the rafters.",
        exit: "ladder",
        returnExit: "down",
      })
    ).refusal,
  ).toBeUndefined();
  const send = () =>
    world.act("bo", "visitor.order", {
      characterId: pilot,
      place: name,
      task: { kind: "find", objectId: "beacon.hammer" },
      word: "return",
    });
  expect((await send()).code).toBe("unknown-space");
  const move = (exit: string) => world.act("bo", "visitor.move", { exit });
  expect((await move("ladder")).refusal).toBeUndefined();
  for (const target of ["here", name]) {
    expect(await world.act("bo", "visitor.examine", { target })).toMatchObject({
      examined: { targetId: lot, name, text: "Canvas covers the rafters. There is a way down." },
    });
  }
  expect((await move("down")).refusal).toBeUndefined();
  expect((await move(name)).refusal).toBeUndefined();
  expect((await move("down")).refusal).toBeUndefined();
  const access = (entry: string) => build({ kind: "access", spaceId: name, entry });
  expect((await access("invited")).refusal).toBeUndefined();
  expect((await send()).code).toBe("unknown-space");
  expect((await access("open")).refusal).toBeUndefined();
  expect(await send()).toMatchObject({
    answer: { reason: "The pilot sets out for the sail loft." },
  });
  const targetTime = world.state().orders![0]!.nextAt;
  const step = await world.act("bo", "world.advance", {
    targetTime,
    maxInputs: 64,
    maxEvents: 1024,
  });
  expect(step.types).toContain("order.moved");
  expect(world.thing(pilot)?.spaceId).toBe(lot);
});
