// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 19
// test-claim: A wait reports to player and owner authored gains and losses only through its own clock advance.
import { expect, it } from "vitest";
import { LivingWorldClient } from "../../../packages/client/src/index.js";
import { guestWorlds, poster } from "./guest-shared-world.js";

it("reports elapsed awards and penalties once even on replay", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call, client, world } = await start("waitscore", true, undefined, {
    time: "play",
    policy: {
      games: [
        {
          id: "watch",
          name: "Watch",
          about: "Stay awake.",
          players: { min: 1, max: 2 },
          start: { on: "world" },
          score: {
            name: "Time",
            points: [
              {
                id: "watch",
                worth: 4,
                says: "You stood watch.",
                when: { is: "elapsed", ms: 60000 },
              },
              {
                id: "toll",
                worth: -2,
                says: "The watch cost oil.",
                when: { is: "elapsed", ms: 120000 },
              },
              {
                id: "extra",
                worth: 8,
                says: "Another watch.",
                when: { is: "elapsed", ms: 240000 },
              },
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
  const { token, world: scope } = (await call("play_start", { entry: "one" })).value;
  const action = { kind: "stand", instruction: { kind: "task", task: "listen" } };
  expect((await call("play_act", { token, action })).value.outcome.status).toBe("committed");
  const sleep = async (key: string) =>
    (await call("sleep", { token, minutes: 3, key })).value.outcome;
  const first = await sleep("first");
  expect(first.scoreChanges).toEqual([
    { gameId: "game-1", act: "world", at: expect.any(String), worth: 4, says: "You stood watch." },
    {
      gameId: "game-1",
      act: "world",
      at: expect.any(String),
      worth: -2,
      says: "The watch cost oil.",
    },
  ]);
  expect((await sleep("next")).scoreChanges).toMatchObject([{ worth: 8 }]);
  await sleep("third");
  const last = await sleep("last");
  expect(last.endings).toEqual([
    {
      gameId: "game-1",
      game: "watch",
      ending: "done",
      says: "Dawn.",
      result: "neither",
      score: 10,
    },
  ]);
  expect((await sleep("last")).endings).toEqual(last.endings);
  const replay = await sleep("first");
  expect(replay.scoreChanges).toEqual(first.scoreChanges);
  expect(replay).not.toHaveProperty("endings");

  const play = new LivingWorldClient(client);
  for (const key of ["first", "last"]) {
    const answer = await play.act(token, {
      key,
      action: { kind: "sleep", minutes: 3 },
      report: {
        reportId: crypto.randomUUID(),
        tool: key,
        app: "reader",
        version: "1",
        modelCalls: [],
      },
    });
    expect(answer.ok).toBe(true);
  }
  const response = await poster(world.origin)(
    "/v1/runtime/model-calls/search",
    { version: 1, ...scope, clientReports: {} },
    world.owner.credential,
  );
  const page = (await response.json()) as { clientReports: { reports: unknown[] } };
  expect(page.clientReports.reports).toMatchObject([
    {
      tool: "last",
      outcome: "done",
      points: [],
      endings: [{ gameId: "game-1", ending: "done", result: "neither", score: 10, says: "Dawn." }],
    },
    {
      tool: "first",
      outcome: "done",
      points: [
        { gameId: "game-1", id: "watch", worth: 4 },
        { gameId: "game-1", id: "toll", worth: -2 },
      ],
    },
  ]);
  expect(page.clientReports.reports[1]).not.toHaveProperty("endings");
});
