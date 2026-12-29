// test-tier: 1
// test-seconds: 20
// test-claim: Looking or replaying after agreement or departure gives the requester their own points through its release only.
// test-reason: Guest keys, clock changes and game facts meet in the Worker and PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

async function watch({ onTestFinished }: import("vitest").TestContext) {
  const start = await guestWorlds(onTestFinished);
  const world = await start("agreement", true, undefined, {
    time: "play",
    policy: {
      games: [
        {
          id: "watch",
          name: "Watch",
          about: "Stay awake.",
          players: { min: 2, max: 2 },
          start: { on: "world" },
          score: {
            name: "Time",
            shared: true,
            points: [
              { id: "watch", worth: 4, when: { is: "elapsed", ms: 60000 } },
              { id: "next", worth: 7, when: { is: "elapsed", ms: 180000 } },
            ],
          },
          endings: [
            {
              id: "done",
              name: "Done",
              how: "Wait.",
              says: "Dawn.",
              when: { is: "elapsed", ms: 600000 },
              result: "neither",
            },
          ],
        },
      ],
    },
  });
  const { call } = world;
  const { token, invitation } = (await call("start_world", {})).value;
  const friend = (await call("enter_world", { invitation })).value;
  return { world, call, token, friend };
}
it("returns the waiting player's points after a friend agrees", async (ctx) => {
  const { world, call, token, friend } = await watch(ctx);
  const wait = async () =>
    (await call("shared_sleep", { token, minutes: 2, key: "first" })).value.outcome;
  expect((await wait()).waitingFor).toEqual([friend.personaId]);
  expect(
    (await call("shared_sleep", { token: friend.token, allowSkip: true })).value.outcome.status,
  ).toBe("committed");
  const answer = await wait();
  const events = await journalOf(world).events();
  expect(
    events.filter((e) => e.payload.fact?.action === "game-points").map((e) => e.payload.fact.worth),
  ).toEqual([4, 4]);
  expect(answer.scoreChanges).toMatchObject([{ gameId: "game-1", worth: 4, act: "world" }]);
  const why = async (token: string) =>
    (await call("play_why", { token, gameId: "game-1" })).value.score;
  expect((await why(friend.token)).changes).toMatchObject([
    { act: "wait", actor: { id: friend.personaId }, worth: 4 },
  ]);
  expect((await why(token)).changes).toEqual([
    { worth: 4, act: "world", at: expect.any(String), says: "watch" },
  ]);
  await call("shared_sleep", { token, minutes: 2, key: "second" });
  expect((await wait()).scoreChanges).toEqual(answer.scoreChanges);
});

it.for(["agrees", "leaves"])(
  "shows the keyless waiter's points when a friend %s",
  async (release, ctx) => {
    const { call, token, friend } = await watch(ctx);
    const held = (await call("shared_sleep", { token, minutes: 2 })).value.outcome;
    expect(held.waitingFor).toEqual([friend.personaId]);
    if (release === "leaves") await call("shared_leave", { token: friend.token });
    else await call("shared_sleep", { token: friend.token, allowSkip: true });
    const look = (await call("shared_look", { token })).value;
    expect(look.acts).toMatchObject([
      {
        act: "wait",
        status: "committed",
        scoreChanges: [{ gameId: "game-1", worth: 4, act: "world" }],
      },
    ]);
  },
);
