// test-tier: 1
// test-seconds: 28
// test-claim: Explicit rest explains missing or exhausted fatigue and still passes time for work and care.
// test-reason: Guest words, locked fatigue and the resulting clock cross MCP, the Worker and PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("explains rest without fatigue and after recovery", async ({ onTestFinished }) => {
  const launch = await guestWorlds(onTestFinished);
  const plain = await launch("plain", true, undefined, { time: "play", modelsOff: true });
  const guest = (await plain.call("play_join", { name: "Ana" })).value;
  const action = { kind: "rest", minutes: 1 };
  expect(
    (await plain.call("play_act", { token: guest.token, action })).value.outcome,
  ).toMatchObject({
    status: "refused",
    code: "policy-denied",
    reason: "Nothing here tires you.",
  });
  const { call } = await launch("work", true, undefined, {
    time: "play",
    modelsOff: true,
    policy: {
      livingOnly: true,
      tiredness: { limit: 2, restMs: 60000 },
      actLengths: { pickup: 0 },
    },
  });
  const { token } = (await call("play_start", { name: "Ben" })).value;
  const rest = async () => (await call("play_act", { token, words: "rest for 1 minute" })).value;
  const fresh = { status: "refused", code: "not-tired", reason: "You are not tired." };
  expect((await rest()).outcome).toMatchObject(fresh);
  const taken = (
    await call("play_act", {
      token,
      action: { kind: "carry", act: "pickup", thingId: "beacon.hammer" },
    })
  ).value;
  expect(taken.look.tiredness).toEqual({ level: 1, limit: 2 });
  expect(taken.may.act).toContainEqual(action);
  expect(await rest()).toMatchObject({
    outcome: { status: "committed" },
    look: { tiredness: { level: 0, limit: 2 } },
  });
  expect((await call("play_act", { token, action })).value.outcome).toMatchObject(fresh);
});

it("keeps timed care breaks and explains the lack of fatigue", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("care", true, undefined, {
    time: "play",
    modelsOff: true,
    policy: { playerNeeds: {} },
  });
  const { token } = (await call("play_join", { name: "Ana" })).value;
  expect(
    (await call("play_act", { token, action: { kind: "rest", minutes: 1 } })).value.outcome,
  ).toMatchObject({
    status: "committed",
    restReason: "Nothing here tires you.",
  });
});

it("answers timed rests while place reactions run", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("places", true, undefined, {
    time: "play",
    steadyWeather: true,
    policy: { playerNeeds: {}, actLengths: { move: 0, care: 0 } },
    behavior: {
      places: [
        { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall", "beacon.store"] },
        { placeId: "beacon.above", spaces: ["beacon.tower"] },
      ],
    },
  });
  const { token } = (await call("play_join")).value;
  for (const minutes of [120, 30]) {
    const { value } = await call("play_act", { token, action: { kind: "rest", minutes } });
    expect(value.outcome).toMatchObject({ status: "committed" });
    expect(value.look.place.id).toBe("beacon.hall");
  }
});
