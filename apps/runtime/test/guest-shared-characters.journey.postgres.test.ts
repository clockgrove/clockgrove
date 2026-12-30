// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 18
// test-claim: A shared guest picks a thing up, sees it held, shows it to a character and gives it to
//   them through the shared tools, and is told in words when a character declines what it is asked,
//   or an errand
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("lets a guest give to, show and ask a character by the ids a look lists", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("open", true);
  const { token } = (await call("shared_join")).value;
  const [thingId, keeper] = ["beacon.hammer", "beacon.master"];

  const taken = await call("shared_carry", { token, act: "pickup", thingId });
  expect(taken.value).toMatchObject({
    outcome: { status: "committed" },
    look: { inventory: [thingId] },
  });
  const shown = await call("shared_use", { token, toolId: thingId, targetId: keeper, use: "show" });
  expect(shown.value.outcome).toMatchObject({ status: "committed" });
  const given = await call("shared_carry", { token, act: "give", thingId, toId: keeper });
  expect(given.value.outcome).toMatchObject({ status: "committed" });
  expect(given.value.look).not.toHaveProperty("inventory");

  const asked = await call("shared_ask", { token, characterId: keeper, act: "go", exit: "north" });
  expect(asked.value.outcome).toMatchObject({
    status: "refused",
    code: "declined",
    reason: "The keeper will not do that when asked.",
  });
  const errand = { place: "Chart gallery", task: "find", thing: "Lamp" };
  const sent = await call("shared_order", { token, act: "send", characterId: keeper, ...errand });
  expect(sent.value.outcome).toMatchObject({
    status: "refused",
    code: "declined",
    reason: "The keeper goes nowhere when asked.",
  });
  expect((await call("shared_order", { token, act: "hear" })).value.outcome).toMatchObject({
    status: "refused",
    code: "no-word",
  });
});
