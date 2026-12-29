// test-tier: 1
// test-seconds: 16
// test-claim: The guest can try hidden matter without the look or referee suggesting it.
// test-reason: The guest menus and direct attempts share a running Worker and persisted world.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";

it("keeps secret matter out of suggestions while judging direct attempts", async ({
  onTestFinished,
}) => {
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
    policy: () => ({ livingOnly: true }),
    refereeScript: { [words]: act("mend", tools, { first: "1" }) },
    facts: [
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
    .toMatchObject({ status: "refused", code: "unavailable" });
  expect
    .soft((await play({ ...mend, materialId: glass })).outcome)
    .toMatchObject({ status: "refused", code: "wrong-material" });
  expect
    .soft((await play(mend)).outcome)
    .toMatchObject({ status: "refused", code: "confirmation-required" });
  expect((await play(bar)).outcome).toMatchObject({ status: "committed", fastening: "barred" });
});
