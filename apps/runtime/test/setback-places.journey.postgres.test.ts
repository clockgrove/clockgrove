// test-tier: 1
// test-seconds: 12
// test-claim: A confirmed fall sends the recovered player and their kept hammer to another place.
// test-reason: Exercises guest confirmation, PostgreSQL place delivery and replay of both owners.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("wakes across places with retained belongings", async ({ onTestFinished }) => {
  const hall = "beacon.hall",
    tower = "beacon.tower",
    hammer = "beacon.hammer";
  const running = await (await guestWorlds(onTestFinished))("setback", true, undefined, {
    time: "play",
    steadyWeather: true,
    modelsOff: true,
    behavior: {
      places: [
        { placeId: "beacon.below", spaces: ["beacon.gallery", hall, "beacon.store"] },
        { placeId: "beacon.above", spaces: [tower] },
      ],
    },
    policy: {
      actLengths: { care: 1 },
      carrying: true,
      game: { harm: true },
      playerNeeds: {
        dangers: [
          {
            spaceId: hall,
            warnings: [{ afterMs: 0, text: "Smoke drifts in." }],
            fatalAfterMs: 180000,
          },
        ],
        setback: { wakeSpaceId: tower, healthCost: 1700, drop: [], extinguish: true },
      },
    },
  });
  const { call } = running;
  const { token } = (await call("play_join", { name: "Ada" })).value;
  expect(
    (await call("shared_carry", { token, act: "pickup", thingId: hammer })).value.outcome.status,
  ).toBe("committed");
  let reply = (await call("shared_sleep", { token, minutes: 5, key: "nap" })).value;
  while (reply.outcome.status === "pending")
    reply = (await call("shared_retry", { token, retry: reply.outcome.retry })).value;
  const fatal = async (confirm?: string) =>
    (await call("play_act", { token, action: { kind: "fatal", ...(confirm && { confirm }) } }))
      .value;
  const warning = await fatal();
  expect(warning.outcome).toMatchObject({
    code: "confirmation-required",
    confirm: expect.any(String),
  });
  const crossing = await fatal(warning.outcome.confirm);
  expect(crossing.outcome).toMatchObject({ status: "committed", crossing: { spaceId: tower } });
  const journal = journalOf(running);
  await expect
    .poll(async () =>
      (await journal.events())
        .filter(({ type }) => type.startsWith("place."))
        .map(({ type }) => type),
    )
    .toEqual(["place.departed", "place.arrived"]);
  const { look } = (await call("play_look", { token: crossing.token })).value;
  expect(look).toMatchObject({
    place: { id: tower },
    inventory: [hammer],
    condition: { health: 8300 },
  });
  await journal.replays("beacon.gallery");
  await journal.replays(tower);
});
