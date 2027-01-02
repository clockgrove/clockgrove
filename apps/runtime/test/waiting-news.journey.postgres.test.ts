// test-tier: 1
// test-seconds: 9.9
// test-claim: Only a player whose word is still needed gets a private skip or together turn signal, once after quiet hours. So does one whose yes an undo or a restart needs, until it is answered or superseded, and one who still owes a sealed round's orders at its reminder. A guest can select speech, arrivals, acts and game endings independently.
// test-reason: Guest perceptions, the committed clock and game seats, and webhook decisions meet at the PostgreSQL sweep.
import { expect, it } from "vitest";
import { HOUR, MINUTE, nightTown, URL_ } from "./night-town.js";
import { roundsGame } from "./rounds-game.js";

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
      (await call("sleep", { token: bo.token, minutes: 7, key })).value.outcome.waitingFor,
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
  const read = (await call("wait", { token })).value;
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
      (await call("action", { token, kind: "game-pass", gameId: "game-1" })).value.outcome.status,
    ).toBe("committed");
  // A skip is visible to Ada, but she chose turns alone.
  await call("sleep", { token: bo.token, minutes: 7 });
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
  expect((await call("wait", { token: ada.token })).value.items).toContainEqual(
    expect.objectContaining({
      category: "turn",
      private: true,
      text: "It is your turn in Table.",
    }),
  );
});

it.concurrent("signals speech, visitors, acts and outcomes independently", async ({
  onTestFinished,
}) => {
  const race = {
    ...table,
    endings: [{ ...table.endings[0], when: { is: "player-in", space: "beacon.gallery" } }],
  };
  const town = await nightTown(onTestFinished, 4, undefined, [race]);
  const { ada, bo, call, teller, sweep, say, sql } = town;
  const { feed, register } = await teller(URL_);
  town.answers(feed.createWebhookHandler());
  await register(ada.token);
  const choose = async (...kinds: string[]) => {
    const { value } = await call("news", { token: ada.token, kinds, quietHours: null });
    expect(value.kinds).toEqual(kinds);
  };
  const sent = async (hour: number, kind: string) => {
    expect(await sweep(hour * HOUR)).toHaveLength(1);
    expect(
      await sql(
        "SELECT jsonb_object_keys(told) FROM clockgrove.member_news_signals ORDER BY decided_at DESC LIMIT 1",
      ),
    ).toBe(kind);
  };
  await choose("friend", "turn", "skip", "speech", "visitor", "act", "outcome");
  await choose("speech");
  await say(ada.token, "Goodbye.");
  const wave = () => call("emote", { token: bo.token, text: "waves." });
  await wave();
  expect(await sweep(15 * MINUTE)).toEqual([]);
  await say(bo.token, "Goodbye.");
  await sent(1, "speech");
  await choose("visitor");
  await say(bo.token, "Someone is coming.");
  expect(await sweep(90 * MINUTE)).toEqual([]);
  await call("play_join");
  await sent(2, "visitor");
  await choose("act");
  await wave();
  await sent(3, "act");
  await choose("outcome");
  await wave();
  expect(await sweep(210 * MINUTE)).toEqual([]);
  const move = await call("go", { token: bo.token, exit: "north" });
  expect(move.value.outcome.endings, move.text).toHaveLength(1);
  await sent(4, "outcome");
});

it.concurrent("separates a visitor's knock from the keeper's spoken reply", async ({
  onTestFinished,
}) => {
  const town = await nightTown(onTestFinished, 1, undefined, undefined, true);
  const { ada, bo, call, teller, sweep, sql } = town;
  const { feed, register } = await teller(URL_);
  town.answers(feed.createWebhookHandler());
  await register(ada.token);
  await call("news", { token: ada.token, kinds: ["act", "speech"], quietHours: null });
  const knock = await call("attempt", { token: bo.token, text: "Knock." });
  expect(knock.value.outcome.status, knock.text).toBe("committed");
  await expect
    .poll(() => sql("SELECT count(*) FROM clockgrove.events WHERE event_type='character.called'"))
    .toBe("1");
  expect(await sweep(HOUR)).toHaveLength(1);
  expect(
    await sql(
      `SELECT string_agg(kind || '=' || event_type, ',' ORDER BY kind)
       FROM clockgrove.member_news_signals, jsonb_each(told) AS fact(kind, item)
       JOIN clockgrove.events ON event_id = item->>'eventId'`,
    ),
  ).toBe("act=visitor.sound,speech=character.called");
});

it.concurrent("asks an away friend once for each undo or restart that needs their yes", async ({
  onTestFinished,
}) => {
  const { ada, bo, call, teller, sweep, say, ...town } = await nightTown(
    onTestFinished,
    9,
    undefined,
    [table],
  );
  const { feed, register } = await teller(URL_);
  town.answers(feed.createWebhookHandler());
  const { token, invitation, world } = (
    await call("play_start", { token: bo.token, key: "ours", time: "play" })
  ).value;
  const friend = (await call("play_join", { token: ada.token, invitation })).value.token;
  const { quietHours } = (await call("news", { token: ada.token })).value;
  await call("news", { token: friend, on: true, kinds: ["skip"], timeZone: "UTC", quietHours });
  await register(friend);
  const undo = async () => (await call("action", { token, kind: "undo" })).value.outcome.undoId;
  const restart = (as: string, confirmation?: string) =>
    call("play_start", {
      ...{ token: as, privateWorldId: world.worldId, operation: "restart" },
      ...(confirmation && { confirmation }),
    });
  await say(token, "Ready?");
  await say(friend, "Ready.");
  const undoId = await undo();
  expect(undoId).toBeTruthy();
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await town.decided()).toBe("delayed:quiet_hours");
  expect(await sweep(3 * HOUR)).toHaveLength(1);
  expect(await undo()).toBe(undoId);
  expect(await sweep(4 * HOUR)).toEqual([]);

  // Declined before a failed post is tried again, it is not sent.
  await call("action", { token: friend, kind: "undo-decline", undoId });
  const second = await undo();
  town.receives(async () => 503);
  expect(await sweep(5 * HOUR)).toHaveLength(1);
  town.receives(async () => 200);
  await call("action", { token: friend, kind: "undo-decline", undoId: second });
  expect(await sweep(6 * HOUR)).toEqual([]);

  // Play since the question ends it; asking again is another.
  await restart(token);
  await say(token, "Not yet.");
  expect(await sweep(7 * HOUR)).toEqual([]);
  await restart(token);
  await restart(token);
  expect(await sweep(8 * HOUR)).toHaveLength(1);
  await restart(token);
  expect(await sweep(9 * HOUR)).toEqual([]);
});

it.concurrent("tells whoever still owes a round's orders again at its reminder", async ({
  onTestFinished,
  expect,
}) => {
  const DAY = 24 * HOUR;
  const round = roundsGame("beacon.lamp", { deadlineMs: 20 * DAY, remindMs: 10_000 });
  const game = { ...round, players: { min: 2, max: 2 } };
  const { ada, bo, call, teller, sweep, ...town } = await nightTown(onTestFinished, 9, undefined, [
    game,
  ]);
  const { feed, register } = await teller(URL_);
  town.answers(feed.createWebhookHandler());
  await register(ada.token);
  await call("news", { token: ada.token, quietHours: null });
  // The town's first round opened before anyone listened.
  for (const { token } of [ada, bo]) {
    const orders = [{ type: "visitor.move", payload: { exit: "north" } }];
    const action = { kind: "game-orders", gameId: "game-1", round: 1, orders };
    const { value, text } = await call("play_act", { token, action });
    expect(value.outcome?.status, text).toBe("committed");
  }
  const told = () =>
    town.sql(`SELECT string_agg(payload #>> '{fact,news}', ',' ORDER BY partition_sequence)
      FROM clockgrove.events WHERE payload #>> '{fact,news}' IS NOT NULL`);
  const look = async () => {
    await call("scene", { token: bo.token });
    return told();
  };
  const waits = (last: string) =>
    expect
      .poll(look, { timeout: 30_000, interval: 500 })
      .toMatch(new RegExp(`opened,${last}$`, "u"));
  await waits("opened");
  expect(await sweep(HOUR)).toHaveLength(1);
  await waits("reminder");
  expect(await sweep(2 * HOUR)).toHaveLength(1);
  expect(await sweep(3 * HOUR)).toEqual([]);
});
