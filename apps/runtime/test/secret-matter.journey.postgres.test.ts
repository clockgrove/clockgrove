// test-tier: 1
// test-seconds: 30
// test-claim: The guest can try hidden matter without the look or referee suggesting it.
// test-reason: The guest menus and direct attempts share a running Worker and persisted world.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";

it("keeps secret matter out of suggestions while judging direct attempts", async ({
  onTestFinished,
}) => {
  const axe = "beacon.axe-01";
  const chair = "beacon.chair";
  const glass = "beacon.glass";
  const desk = "beacon.desk";
  const hammer = "beacon.hammer";
  const tools = { toolId: hammer, targetId: desk };
  const mend = { kind: "mend", ...tools, materialId: chair };
  const bar = { kind: "bar", objectId: chair, targetId: "beacon.chest" };
  const words = "Mend the desk with the hammer using the chair.";
  const { call } = await (await guestWorlds(onTestFinished))("secret-matter", true, undefined, {
    time: "play",
    policy: ({ entities, spaces }) => ({
      livingOnly: true,
      entities: entities.map((item) => (item.id === axe ? { ...item, toolUses: ["pry"] } : item)),
      spaces: spaces.map((room) =>
        room.id === "beacon.hall"
          ? {
              ...room,
              exits: room.exits.map((exit) =>
                exit.name === "north" ? { ...exit, way: { covers: [glass] } } : exit,
              ),
            }
          : room,
      ),
    }),
    refereeScript: { [words]: act("mend", tools, { first: "1" }) },
    facts: [
      { subject: axe, fact: "mass", value: 500, secret: true },
      { subject: axe, fact: "material", value: "oak" },
      { subject: axe, fact: "size", value: "armful" },
      { subject: chair, fact: "mass", value: 5000 },
      { subject: chair, fact: "material", value: "oak", secret: true },
      { subject: chair, fact: "size", value: "armful" },
      { subject: desk, fact: "condition", value: "cracked" },
      { subject: desk, fact: "mass", value: 5000 },
      { subject: desk, fact: "material", value: "wood" },
      { subject: glass, fact: "mass", value: 200 },
      { subject: glass, fact: "material", value: "glass", secret: true },
      { subject: hammer, fact: "mass", value: 1000 },
      { subject: hammer, fact: "material", value: "iron" },
      { subject: "visitor", fact: "mends", value: ["wood"] },
    ],
  });
  const { token } = (await call("play_start")).value;
  const play = async (action: object) => (await call("play_act", { token, action })).value;
  const { may, outcome } = await play({ kind: "carry", act: "pickup", thingId: hammer });
  expect(outcome.status).toBe("committed");
  expect(may.act).toContainEqual({ kind: "hit", ...tools });
  expect.soft(may.act).not.toContainEqual(bar);
  expect.soft(may.act).not.toContainEqual(mend);
  expect.soft(may.act).not.toContainEqual({ kind: "hit", toolId: hammer, targetId: chair });
  expect.soft(may.inputs).not.toContainEqual({ kind: "mend" });
  expect.soft(may.inputs).not.toContainEqual({ kind: "bar" });
  expect
    .soft((await call("shared_attempt", { token, text: words })).value.outcome)
    .toMatchObject({ status: "refused", code: "invalid_output" });
  expect
    .soft((await play({ ...mend, materialId: glass })).outcome)
    .toMatchObject({ status: "refused", code: "wrong-material" });
  expect
    .soft((await play(mend)).outcome)
    .toMatchObject({ status: "refused", code: "confirmation-required" });
  expect((await play(bar)).outcome).toMatchObject({ status: "committed", fastening: "barred" });

  const held = await play({ kind: "carry", act: "pickup", thingId: axe });
  expect(held.outcome.status).toBe("committed");
  const pry = { kind: "force", target: "north", toolId: axe };
  expect(held.may.act).not.toContainEqual(pry);
  expect(held.may.act).not.toContainEqual({ kind: "hit", toolId: axe, targetId: desk });
  expect((await play(pry)).outcome).toMatchObject({ status: "committed", fastening: "forced" });
});
