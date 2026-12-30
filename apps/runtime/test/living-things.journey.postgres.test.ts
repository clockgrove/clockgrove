// test-tier: 1
// test-seconds: 30
// test-claim: Fuel consumption, fire, repair, breakage and a rank earned beyond a lock survive replay.
// test-reason: Scheduled oil use and guest actions must agree with the saved PostgreSQL journal.
import { expect, it } from "vitest";
import { desk, facts, gallery, hall, hammer, journey } from "./living-play.js";

it("burns lamp fuel only while lit and sets the desk on fire", async (ctx) => {
  const lamp = hammer;
  const { act, replays, run, ada } = await journey(ctx, {
    stacks: { hammer: ["oil", 3] },
    facts: facts(desk, { material: "oak" }),
    elementClasses: [{ material: "oak", status: "confirmed", class: "wood" }],
    policy: ({ entities }) => ({
      livingOnly: true,
      fire: true,
      actLengths: { pickup: 0, light: 0, hold: 0 },
      entities: entities.map((item) =>
        item.id === lamp ? { ...item, name: "Lamp", light: { flame: true, heat: true } } : item,
      ),
    }),
    // The Expedition wick consumes one unit per minute of burning.
    behavior: {
      processes: [
        {
          id: "wick",
          firstAtMs: 60000n,
          periodMs: 60000n,
          principalId: "steward",
          command: {
            type: "amount.settle",
            payload: {
              schemaVersion: 1,
              kind: "oil",
              objectId: lamp,
              quantity: 1,
              change: "use",
              when: { burning: true },
            },
          },
        },
      ],
    },
  });
  const minute = { kind: "sleep", minutes: 1 };
  await act({ kind: "carry", act: "pickup", thingId: lamp });
  expect((await act(minute)).counted).toContainEqual(
    expect.objectContaining({ id: lamp, count: 3 }),
  );
  await act({ kind: "light", target: lamp });
  expect((await act(minute)).counted).toContainEqual(
    expect.objectContaining({ id: lamp, count: 2 }),
  );
  const witness = await run("play_join", { name: "Bo" });
  const action = { kind: "hold", objectId: lamp, targetId: desk };
  const { outcome } = await run("play_act", { token: ada.token, action });
  expect(outcome).toMatchObject({ status: "refused", code: "confirmation-required" });
  await act({ ...action, confirm: outcome.confirm });
  expect((await run("play_look", { token: witness.token })).perceived).toContain(
    "Ada lights Desk.",
  );
  await replays();
});

it("mends and breaks a desk, unlocks the gallery and earns a rank", async (ctx) => {
  const wood = "beacon.axe-01";
  const { act, run, ada, see, replays } = await journey(ctx, {
    facts: [
      ...facts(wood, { mass: 500, material: "wood" }),
      ...facts(desk, { mass: 5000, material: "wood" }),
      ...facts(hammer, { mass: 1000, material: "iron" }),
      ...facts("visitor", { mends: ["wood"] }),
    ],
    policy: {
      livingOnly: true,
      fastenings: [
        {
          id: "door",
          kind: "lock",
          on: { spaceId: hall, exit: "north" },
          keyId: hammer,
          withstands: 60,
        },
      ],
      games: [
        {
          id: "sights",
          name: "Sights",
          about: "Explore.",
          players: { min: 1, max: 2 },
          start: { on: "players" },
          score: {
            name: "Finds",
            ranks: [
              { score: 0, title: "Visitor" },
              { score: 2, title: "Scout" },
            ],
            points: [
              {
                id: "view",
                worth: 2,
                says: "You reached the lookout.",
                when: { is: "player-in", space: gallery },
              },
            ],
          },
          endings: [
            {
              id: "done",
              name: "Done",
              how: "Stay an hour.",
              says: "Time is up.",
              when: { is: "elapsed", ms: 3600000 },
              result: "neither",
            },
          ],
        },
      ],
    },
  });
  await act({ kind: "game-start", game: "sights" });
  const score = async () => (await see("play_games")).playing[0].score;
  expect(await score()).toMatchObject({ yours: 0, rank: "Visitor" });
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  const work = async (action: object) => {
    const { outcome } = await run("play_act", { token: ada.token, action });
    if (outcome.confirm) await act({ ...action, confirm: outcome.confirm });
    else expect(outcome).toMatchObject({ status: "committed" });
  };
  const hit = { kind: "hit", toolId: hammer, targetId: desk };
  const lastChange = async () =>
    (await run("play_why", { token: ada.token, thing: desk })).changes.at(-1);
  await work(hit);
  await work({ ...hit, kind: "mend", materialId: wood });
  expect(await lastChange()).toMatchObject({
    how: "mend",
    used: wood,
    from: "cracked",
    to: "whole",
  });
  await work(hit);
  await work(hit);
  expect(await lastChange()).toMatchObject({ how: "blow", from: "cracked", to: "broken" });
  const north = { kind: "go", exit: "north" };
  await act(north, "fastened");
  await act({ kind: "unfasten", target: "north" });
  expect((await act(north)).place.id).toBe(gallery);
  expect(await score()).toMatchObject({
    yours: 2,
    rank: "Scout",
    changes: [{ worth: 2, says: "You reached the lookout." }],
  });
  await replays();
});
