// test-tier: 1
// test-seconds: 20
// test-claim: Care and holding phrases preserve name punctuation before optional sentence punctuation.
// test-reason: Two guests exchange offers through the model-free Worker and PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("plays punctuated care and holding offers straight from a look", async ({ onTestFinished }) => {
  const objectId = "beacon.axe-01";
  const { call } = await (await guestWorlds(onTestFinished))("phrases", true, undefined, {
    modelsOff: true,
    time: "play",
    policy: ({ entities }) => ({
      carrying: true,
      playerNeeds: { clothing: [objectId] },
      entities: entities.map((item) => (item.id === objectId ? { ...item, name: "Cap!" } : item)),
    }),
  });
  const sam = (await call("play_join", { name: "Sam Jr." })).value;
  const bo = (await call("play_join", { name: "Bo", allowSkip: true })).value;
  const play = async (token: string, input: object) => {
    const { value, text } = await call("play_act", { token, ...input });
    expect(value.outcome, text).toMatchObject({ status: "committed" });
    return value;
  };
  const repeat = (token: string, offers: { says: string }[], phrase: string, suffix = "") => {
    const offer = offers.find(({ says }) => says === phrase);
    expect(offer).toBeDefined();
    return play(token, { words: offer!.says + suffix });
  };
  const taken = await play(sam.token, {
    action: { kind: "carry", act: "pickup", thingId: objectId },
  });
  const worn = await repeat(sam.token, taken.look.care, "wear Cap!");
  expect(worn.look.condition.worn).toEqual([objectId]);
  const seen = await repeat(bo.token, bo.look.care, "look at Sam Jr.");
  expect(seen.outcome.signs.worn).toEqual([objectId]);
  const removed = await repeat(sam.token, worn.look.care, "remove Cap!", ".");
  expect(removed.look.condition.worn).toEqual([]);
  const again = await repeat(bo.token, seen.look.care, "look at Sam Jr.", ".");
  expect(again.outcome.signs.worn).toEqual([]);
  await repeat(sam.token, removed.look.holdChoices, "ask Bo to hold Cap! for you");
  const pending = (await call("play_look", { token: bo.token })).value;
  const held = await repeat(bo.token, pending.look.holdChoices, "agree to hold Cap! for Sam Jr.");
  expect(held.look.inventory).toEqual([objectId]);
  const ended = await repeat(bo.token, held.look.holdChoices, "end holding Cap! for Sam Jr.", ".");
  expect(ended.look.holdsFor).toBeUndefined();
});
