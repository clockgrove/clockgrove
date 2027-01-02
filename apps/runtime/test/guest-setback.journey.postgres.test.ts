// test-tier: 1
// test-seconds: 42
// test-claim: Guests confirm lasting injury and a timed setback by action or words, while ordinary elapsed needs and care retain their journal shapes.
// test-reason: The personal confirmation and persisted events cross the guest tools, Worker and PostgreSQL.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { guestWorlds, journalOf, type World } from "./guest-shared-world.js";

function player(call: World["call"], token: string) {
  return async (choice: object | string) => {
    const args = typeof choice === "string" ? { words: choice } : { action: choice };
    let result = await call("play_act", { token, ...args });
    while (result.value.outcome?.status === "pending")
      result = await call("play_act", { token, retry: result.value.outcome.retry });
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
}

it.for(["town", "private"])(
  "confirms fatal steps after a personal warning in %s play",
  async (mode, { onTestFinished }) => {
    const { call } = await (await guestWorlds(onTestFinished))("smoke", true, undefined, {
      modelsOff: true,
      time: "play",
      policy: {
        harm: true,
        actLengths: { care: 0 },
        playerNeeds: {
          dangers: [
            {
              spaceId: "beacon.hall",
              warnings: [{ afterMs: 0, text: "Smoke!" }],
              fatalAfterMs: 60000,
            },
          ],
          setback: { wakeSpaceId: "beacon.gallery", healthCost: 1700, drop: [], extinguish: false },
        },
      },
    });
    const words = mode === "private";
    const joined = await call(words ? "play_start" : "play_join");
    expect(joined.error, joined.text).toBe(false);
    const { token } = joined.value;
    const act = player(call, token);
    const exposed = await act({ kind: "rest", minutes: 1 });
    expect(exposed.outcome).toMatchObject({ status: "committed" });
    expect(exposed.look.condition).toMatchObject({ health: 0, fatal: true });
    const warning = await act(words ? "take the fatal step" : { kind: "fatal" });
    expect(warning.outcome).toMatchObject({
      code: "confirmation-required",
      reason:
        "Smoke! You will die and wake in Chart gallery with 8300 health. You keep everything you carry. No saved points will be erased. Take the fatal step?",
      confirm: expect.any(String),
    });
    expect(warning.look).toMatchObject({
      place: { id: "beacon.hall" },
      condition: { health: 0, fatal: true },
    });
    const { confirm } = warning.outcome;
    const awake = await act(words ? "confirm fatal " + confirm : { kind: "fatal", confirm });
    expect(awake.outcome).toMatchObject({ status: "committed" });
    expect((await call("play_look", { token })).value.look).toMatchObject({
      place: { id: "beacon.gallery" },
      condition: { health: 8300, fatal: false },
    });
  },
);

it("records ordinary play without danger or setback", async ({ onTestFinished }) => {
  const axe = "beacon.axe-01";
  const host = await (await guestWorlds(onTestFinished))("ordinary", true, undefined, {
    time: "play",
    modelsOff: true,
    steadyWeather: true,
    policy: { carrying: true, playerNeeds: { clothing: [axe] }, actLengths: { care: 0 } },
  });
  const journal = journalOf(host);
  const { token } = (await host.call("play_join")).value;
  const act = player(host.call, token);
  expect((await act({ kind: "rest", minutes: 1 })).outcome.status).toBe("committed");
  // The fixture starts at 100000 ms. One decision interval adds 100 hunger and 50 thirst.
  const vitals = (await journal.events()).flatMap(({ payload }) => {
    if (!payload.kernelEvent) return [];
    const event = decodeCanonicalNode(payload.kernelEvent) as { playerVitals?: object[] };
    // Canonical records have null prototypes. Compare every own field with a literal.
    return event.playerVitals?.map((row) => ({ ...row })) ?? [];
  });
  expect(vitals).toStrictEqual([
    {
      integratedAt: 100120n,
      hunger: 0,
      hungerRemainder: 12000n,
      thirst: 0,
      thirstRemainder: 6000n,
      health: 10000,
      healthRemainder: 0n,
      wetness: 0,
      wetnessRemainder: 0n,
    },
    {
      integratedAt: 160000n,
      hunger: 100,
      hungerRemainder: 0n,
      thirst: 50,
      thirstRemainder: 0n,
      health: 10000,
      healthRemainder: 0n,
      wetness: 0,
      wetnessRemainder: 0n,
    },
  ]);
  expect((await act({ kind: "carry", act: "pickup", thingId: axe })).outcome.status).toBe(
    "committed",
  );
  expect((await act("wear Axe")).outcome.status).toBe("committed");
  expect(
    (await journal.events()).filter((e) => e.type === "visitor.care").map((e) => e.payload),
  ).toStrictEqual([{ action: { kind: "wear", objectId: axe } }]);
  await journal.replays();
});

it("confirms lasting steps only after warning the guest", async ({ onTestFinished }) => {
  const host = await (await guestWorlds(onTestFinished))("injury", true, undefined, {
    modelsOff: true,
    time: "play",
    policy: { harm: true, playerNeeds: {}, actLengths: { care: 0 } },
  });
  const journal = journalOf(host);
  const { token } = (await host.call("play_join")).value;
  const act = player(host.call, token);
  // The join's own rules run after its answer.
  await expect.poll(journal.ruled).toBe(true);
  const before = await journal.events();
  const warning = await act({ kind: "lasting" });
  expect(warning.outcome).toMatchObject({
    code: "confirmation-required",
    reason: "This will leave you with a lasting injury that treatment cannot heal. Continue?",
    confirm: expect.any(String),
  });
  expect(warning.look.condition.injured).toBe(false);
  expect(await journal.events()).toEqual(before);
  const confirmed = await act("confirm lasting " + warning.outcome.confirm);
  expect(confirmed.outcome.status).toBe("committed");
  expect(confirmed.look.condition.injured).toBe(true);
  expect(
    (await journal.events()).filter((e) => e.type === "visitor.care").map((e) => e.payload.action),
  ).toEqual([{ kind: "lasting", agree: ["harm", "lasting"] }]);
  await journal.replays();
});
