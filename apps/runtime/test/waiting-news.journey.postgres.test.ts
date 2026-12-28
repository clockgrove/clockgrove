// test-tier: 1
// test-seconds: 9.9
// test-claim: Only a player whose word is still needed gets a private skip or together turn signal, once after quiet hours.
// test-reason: Guest perceptions, the committed clock and game seats, and webhook decisions meet at the PostgreSQL sweep.
import { expect, it } from "vitest";
import { HOUR, MINUTE, nightTown, URL_ } from "./night-town.js";

const table = {
  id: "table",
  name: "Table",
  about: "Take the hammer.",
  start: { on: "world" },
  players: { min: 2, max: 2 },
  turns: {
    acts: ["take"],
    pieces: ["beacon.hammer"],
    leaveOnExit: false,
    phases: [
      { id: "orders", rule: "together", lengthMs: 60000, waitFor: "everyone", advance: false },
    ],
  },
  endings: [
    {
      id: "late",
      name: "Late",
      how: "Wait.",
      says: "It is late.",
      when: { is: "elapsed", ms: 10000 * HOUR },
      result: "neither",
    },
  ],
};

it.concurrent("tells only of a skip still waiting for Ada's word", async ({ onTestFinished }) => {
  const town = await nightTown(onTestFinished, 3, undefined, [table]);
  const { ada, bo, call, teller, sweep, say, decided } = town;
  const { feed, register } = await teller(URL_);
  town.answers(feed.createWebhookHandler());
  await register(ada.token);
  const handle = await town.registered();
  const token = ada.token;
  expect((await call("news", { token, kinds: ["skip"] })).value).toMatchObject({
    kinds: ["skip"],
    offered: expect.arrayContaining([
      expect.objectContaining({ kind: "skip", staleAfterHours: 24 }),
    ]),
  });
  const ask = async (key: string) => {
    expect(
      (await call("shared_sleep", { token: bo.token, minutes: 7, key })).value.outcome.waitingFor,
    ).toEqual([ada.personaId]);
  };
  // A request is personal skip news. Bo chose it too, but already voted.
  const other = await teller(URL_);
  town.answers(other.feed.createWebhookHandler());
  await other.register(bo.token);
  await call("news", { token: bo.token, kinds: ["skip"] });
  await ask("first");
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await decided()).toBe("delayed:quiet_hours");
  await say(bo.token, "Still awake.");
  expect(await sweep(30 * MINUTE)).toEqual([]);
  expect(await decided()).toMatch(/^rejected:/u);
  expect((await call("news", { token })).value.used).toBe(0);
  await ask("second");
  expect(await sweep(HOUR)).toEqual([]);
  expect(await decided()).toContain("delayed:quiet_hours");
  const posts = await sweep(4 * HOUR);
  expect(posts).toHaveLength(1);
  expect(JSON.parse(posts[0]!.body).data).toEqual({ handle });
  expect(await sweep(5 * HOUR)).toEqual([]);
  const read = (await call("shared_wait", { token })).value;
  expect(read.items).toContainEqual(
    expect.objectContaining({
      category: "skip",
      private: true,
      text: "The others want to skip ahead and wait for your word.",
    }),
  );

  // A failed post must not be retried after its requester withdraws.
  await say(token, "I am here.");
  await ask("third");
  town.receives(async () => 503);
  expect(await sweep(6 * HOUR)).toHaveLength(1);
  await say(bo.token, "Never mind.");
  expect(await sweep(7 * HOUR)).toEqual([]);
});

it.concurrent("sends a together turn once when the other player opens the next round", async ({
  onTestFinished,
}) => {
  const town = await nightTown(onTestFinished, 3, undefined, [table]);
  const { ada, bo, call, teller, sweep, decided } = town;
  const { feed, register } = await teller(URL_);
  town.answers(feed.createWebhookHandler());
  await register(ada.token);
  const pass = async (token: string) =>
    expect(
      (await call("shared_commons", { token, kind: "game-pass", gameId: "game-1" })).value.outcome
        .status,
    ).toBe("committed");
  // A skip is visible to Ada, but she chose turns alone.
  await call("shared_sleep", { token: bo.token, minutes: 7 });
  expect(await sweep(11 * MINUTE)).toEqual([]);
  expect(await decided()).toBe("");
  await pass(ada.token);
  await pass(bo.token);
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await decided()).toBe("delayed:quiet_hours");
  // Ada finishes during quiet hours. Bo's pass then opens a fresh round.
  await pass(ada.token);
  expect(await sweep(30 * MINUTE)).toEqual([]);
  expect(await decided()).toMatch(/^rejected:/u);
  await pass(bo.token);
  await pass(bo.token);
  expect(await sweep(3 * HOUR)).toHaveLength(1);
  expect(await sweep(4 * HOUR)).toEqual([]);
  expect((await call("shared_wait", { token: ada.token })).value.items).toContainEqual(
    expect.objectContaining({
      category: "turn",
      private: true,
      text: "It is your turn in game-1.",
    }),
  );
});
