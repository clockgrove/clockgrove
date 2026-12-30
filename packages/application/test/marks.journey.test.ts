// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: Forced fastenings and anonymous tracks survive replay, visible locally until weather or time erases tracks. Sentences name things with the articles their pack declares.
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
  const here = () => world.act("bo", "visitor.examine", { target: "here" });
  expect(await here()).toMatchObject({
    examined: { text: expect.stringContaining("The way north is held shut.") },
  });
  for (const target of ["beacon.chest", "north"])
    expect((await world.act("ada", "visitor.force", { target })).refusal).toBeUndefined();
  expect(await examine()).toMatchObject({ examined: { text: expect.stringContaining(marks) } });
  expect(await here()).toMatchObject({
    examined: { text: expect.stringContaining("There is a way north.") },
  });
  for (const room of [hall, gallery])
    expect(lookAsVisitor(world.policy, room, world.state(), [], "public")).toMatchObject({
      description: expect.stringContaining(marks),
    });
});

it("replays tracks at both ends, washes exposed ground and ages covered ground", async () => {
  const world = await living(
    (policy) => policy,
    [
      { subject: hall, fact: "footing", value: "soft" },
      { subject: hall, fact: "ground", value: "sand" },
      { subject: hall, fact: "water", value: "shallow" },
      { subject: gallery, fact: "footing", value: "soft" },
      { subject: gallery, fact: "sky", value: "covered" },
      { subject: "visitor", fact: "height", value: "tall" },
    ],
  );
  await world.join("ada");
  const read = async (sense?: string) => {
    const result = await world.act("ada", "visitor.examine", {
      target: "here",
      ...(sense && { sense }),
    });
    return (result.append.stableResult as { examined: { text: string } }).examined.text;
  };
  const look = (room: SpaceId) => lookAsVisitor(world.policy, room, world.state(), [], "public");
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
    lookAsVisitor({ ...world.policy, bodySenses: ["touch"] }, hall, world.state(), [], "public"),
  ).toMatchObject({ description: "You cannot see." });
  const rain = async (rainIntensity: number) => {
    const changed = await world.act("ada", "world.weather.set", {
      schemaVersion: 2,
      rainIntensity,
    });
    expect(changed.refusal).toBeUndefined();
    expect(world.state().weather.rainIntensity).toBe(rainIntensity);
  };
  expect(await read()).toContain("A trail of large footprints leads from south.");
  expect(await read("touch")).not.toContain("footprints");
  await rain(5000);
  expect(await read()).not.toContain("Rain falls here.");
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
  const wet = await read();
  expect(wet).toContain("Wet coats hang beside the iron stairs.");
  expect(wet).toContain("There is a way north.");
  expect(wet).toContain("The ground here is sand.");
  expect(wet).toContain("Shallow water covers the ground here.");
  expect(wet).toContain("Rain falls here.");
  expect(wet).not.toContain("footprints");
  expect(await read("listen")).toBe("Rain falls here.");
  await rain(0);
  expect(await read()).not.toContain("Rain falls here.");
  expect(look(hall)).toMatchObject({ description: expect.not.stringContaining("footprints") });
  world.later(86_399_999n);
  expect(look(gallery)).toMatchObject({ description: expect.stringContaining("footprints") });
  world.later(1n);
  expect(look(gallery)).toMatchObject({ description: expect.not.stringContaining("footprints") });
});

it("keeps sheltered marks through rain and leaves none under permanent rain", async () => {
  const world = await living(
    (policy) => policy,
    [
      { subject: hall, fact: "footing", value: "soft" },
      { subject: gallery, fact: "footing", value: "soft" },
      { subject: hall, fact: "sky", value: "rain" },
      { subject: gallery, fact: "sky", value: "covered" },
    ],
  );
  await world.join("ada");
  const weather = async (rainIntensity: number) => {
    expect(
      (await world.act("ada", "world.weather.set", { schemaVersion: 2, rainIntensity })).refusal,
    ).toBeUndefined();
  };
  await weather(0);
  const move = async (exit: string) => {
    expect((await world.act("ada", "visitor.move", { exit })).refusal).toBeUndefined();
    expect(world.state().footprints?.map((print) => print.spaceId)).toEqual([gallery]);
  };
  await move("north");
  await weather(5000);
  expect(lookAsVisitor(world.policy, gallery, world.state(), [], "public")).toMatchObject({
    description: expect.stringContaining("footprints leads from south."),
  });
  await weather(0);
  await move("south");
  expect(lookAsVisitor(world.policy, hall, world.state(), [], "public")).toMatchObject({
    description: expect.not.stringContaining("footprints"),
  });
});

it("names things in sentences with the article each declares, or none", async () => {
  const [lamp, pegs, box] = ["beacon.hammer", "beacon.chest", "beacon.axe-01"] as const;
  const named: Record<string, object> = {
    [lamp]: { article: "an", name: "hurricane lamp", light: { flame: true, heat: true } },
    [pegs]: { article: "those", name: "pegs" },
    [box]: { proper: true, name: "iBox Blue" },
    "beacon.chair": { group: "sorry stools", discoverBy: "touch" },
  };
  const world = await living(
    (policy) => ({
      ...policy,
      entities: policy.entities.map((e) => ({ ...e, ...named[e.id] })),
      fastenings: [{ id: "tie", kind: "chain", on: { entityId: box }, to: pegs, withstands: 1 }],
    }),
    [
      { subject: box, fact: "size", value: "armful" },
      { subject: box, fact: "mass", value: 900 },
      { subject: box, fact: "material", value: "oak" },
    ],
  );
  await world.join("ada");
  await world.join("bo");
  const told = async (type: string, payload: object, who: "ada" | "bo" = "ada") => {
    const { append, refusal } = await world.act(who, `visitor.${type}`, payload);
    const { elementOutcomes, examined } = append.stableResult as {
      elementOutcomes?: string[];
      examined?: { text: string };
    };
    return refusal?.reason ?? examined?.text ?? elementOutcomes?.join(" ");
  };
  const flame = (kind: string) => told("sense", { action: { kind, target: lamp } });
  const pickup = (objectId: string) => told("mobility", { action: { kind: "pickup", objectId } });
  expect(await flame("light")).toBe("An hurricane lamp is now lit.");
  expect(await flame("extinguish")).toBe("An hurricane lamp went out.");
  expect(await pickup("sorry stools")).toBe("You cannot tell sorry stools apart in the light.");
  expect(await pickup(box)).toBe("A chain holds it to those pegs.");
  await told("force", { target: box });
  expect(await told("examine", { target: "here" })).toContain(
    "There are marks of force on iBox Blue.",
  );
  expect(await told("bar", { objectId: box, targetId: pegs })).toBeUndefined();
  expect(await told("unfasten", { target: pegs })).toBe(
    "It is barred by iBox Blue. Move the bar first.",
  );
  expect(await pickup(lamp)).toBeUndefined();
  expect(await told("examine", { target: world.body("ada")!.personaId }, "bo")).toContain(
    "They carry an hurricane lamp.",
  );
  await told("brace", { objectId: lamp, exit: "north" });
  expect(await told("move", { exit: "north" })).toContain(
    "An hurricane lamp is set against it; take it away first.",
  );
});
