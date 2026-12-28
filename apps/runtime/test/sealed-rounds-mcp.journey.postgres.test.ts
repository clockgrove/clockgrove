// test-tier: 1
// test-seconds: 11
// test-claim: Over /mcp a guest's sealed orders are marked private in their own answers and found in nobody else's until the round settles; each then hears what came of theirs and why, and one who agreed to messages is told that a round waits. A late guest orders from the next round.
// test-reason: The tools, the account, the alarm that settles a round and the cron's sweep meet only in the served world.
import { expect, it } from "vitest";
import { HOUR, MINUTE, nightTown, URL_ } from "./night-town.js";

const PLANTED = "beacon.planted-secret";
const mobility = (objectId: string) => ({
  type: "visitor.mobility",
  payload: { action: { kind: "pickup", objectId } },
});
const valleys = {
  id: "valleys",
  name: "Valleys",
  about: "One set of orders a day.",
  start: { on: "world" },
  players: { min: 2, max: 4 },
  score: {
    name: "Tools",
    points: [
      { id: "found", worth: 2, group: true, when: { is: "player-holds", thing: "beacon.hammer" } },
    ],
  },
  turns: {
    acts: ["take", "move"],
    pieces: ["beacon.hammer"],
    leaveOnExit: false,
    phases: [
      {
        id: "night",
        rule: "sealed",
        from: "everyone",
        orders: { most: 3, kinds: ["take", "move"] },
        conflicts: "none",
        missing: "hold",
        lengthMs: 600_000,
        deadlineMs: 72 * HOUR,
        advance: false,
      },
    ],
  },
  endings: [
    {
      id: "late",
      name: "Late",
      how: "Wait.",
      says: "It is late.",
      when: { is: "elapsed", ms: 10_000 * HOUR },
      result: "neither",
    },
  ],
};
interface Item {
  readonly category: string;
  readonly text: string;
  readonly private?: true;
  readonly eventIds: readonly string[];
}

it("keeps a planted order out of every other guest's answers and seats a late guest only next round", async ({
  onTestFinished,
}) => {
  const town = await nightTown(onTestFinished, 3, undefined, [valleys]);
  const { call, sql, ada, bo, teller, sweep } = town;
  const { feed, register } = await teller(URL_);
  town.answers(feed.createWebhookHandler());
  await register(bo.token);
  const gameId = "game-1";
  const give = async (token: string, orders: object[], round = 1) =>
    (await call("play_act", { token, action: { kind: "game-orders", gameId, round, orders } }))
      .value;
  const turnOf = async (token: string) =>
    (await call("play_games", { token })).value.playing[0].turn;
  const opened = await turnOf(ada.token);
  expect(opened).toMatchObject({ round: 1, of: 2, deadline: expect.any(String) });

  const gamesOf = async (token: string) => (await call("play_games", { token })).value;
  const before = await gamesOf(bo.token);
  const given = await give(ada.token, [mobility(PLANTED), mobility("beacon.hammer")]);
  expect(given.outcome, JSON.stringify(given)).toMatchObject({ status: "committed" });
  expect(await turnOf(ada.token)).toMatchObject({
    done: true,
    yours: { private: true, orders: [mobility(PLANTED), mobility("beacon.hammer")] },
  });
  expect(await gamesOf(bo.token)).toEqual(before);
  const answers: string[] = [];
  for (const tool of ["play_look", "play_games", "play_recap", "shared_look", "shared_notebook"])
    answers.push((await call(tool, { token: bo.token })).text);
  answers.push(JSON.stringify(await give(bo.token, [mobility("beacon.nothing")], 7)));
  expect(answers.join("\n")).toContain("Round 7 has not opened. Round 1 is open now.");
  expect(answers.join("\n")).not.toContain(PLANTED);
  expect(JSON.parse(answers[1]!).playing[0].turn).toMatchObject({ done: false, of: 2 });

  const old = "beacon.replaced-secret";
  expect((await give(ada.token, [mobility(old)])).outcome.status).toBe("committed");
  expect((await turnOf(ada.token)).yours.orders).toEqual([mobility(old)]);
  expect((await give(ada.token, [])).outcome.status).toBe("committed");
  expect((await turnOf(ada.token)).yours).toEqual({ private: true, orders: [] });
  expect(await gamesOf(bo.token)).toEqual(before);
  for (const token of [ada.token, bo.token])
    for (const tool of ["play_games", "play_recap", "shared_notebook"])
      expect((await call(tool, { token })).text).not.toContain(old);

  // Ada takes theirs back, which the round waits for again, and gives them once Bo is done. The world's
  // own alarm then settles them all, and a new round opens.
  const withdraw = { kind: "game-withdraw", gameId, round: 1 };
  const withdrawn = await call("play_act", { token: ada.token, action: withdraw });
  expect(withdrawn.value.outcome).toMatchObject({ status: "committed" });
  expect(await turnOf(ada.token)).toEqual(opened);
  expect(await gamesOf(bo.token)).toEqual(before);
  expect((await give(bo.token, [])).outcome).toMatchObject({ status: "committed" });
  expect(await turnOf(bo.token)).toMatchObject({ round: 1, done: true, of: 2 });
  const last = await give(ada.token, [mobility(PLANTED), mobility("beacon.hammer")]);
  const rounds = () =>
    sql(`SELECT string_agg(payload #>> '{fact,turn,round}', ',' ORDER BY partition_sequence)
      FROM clockgrove.events WHERE payload #>> '{fact,news}' = 'opened'`);
  await expect.poll(rounds, { timeout: 30_000, interval: 200 }).toBe("1,2");
  const score = async (token: string) => (await call("play_why", { token, gameId })).value.score;
  expect(await score(ada.token)).toMatchObject({ yours: 2 });
  expect(await score(bo.token)).toMatchObject({ yours: 0 });
  // Bo agreed to messages, is away, and is told that it is their turn, in their own morning.
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await sweep(2 * HOUR + 5 * MINUTE)).toHaveLength(1);
  expect(await sql("SELECT told FROM clockgrove.member_news_signals")).toContain('"turn"');

  // Ada heard it all in the answer to the orders that closed the round, or since.
  const heard = async (token: string, earlier: Item[] = []) => [
    ...earlier,
    ...((await call("play_look", { token })).value.items as Item[]),
  ];
  const [adas, bos] = [await heard(ada.token, last.items), await heard(bo.token)];
  expect(
    JSON.stringify([adas, bos, await gamesOf(ada.token), await gamesOf(bo.token)]),
  ).not.toContain(old);
  const closing = "Round 1 of Valleys closed: everyone's orders were in.";
  const waiting = expect.stringMatching(/^Round 2 of Valleys is open and waits for your orders\./);
  // The order that worked is an act like any other once it is carried out, so Bo sees the take.
  expect(bos.map(({ category, text, private: own }) => [category, text, own])).toEqual([
    ["round", closing, undefined],
    ["handling", expect.stringMatching(/^Guest \w+ takes Hammer\.$/), undefined],
    ["round", expect.stringContaining("You gave nothing for it."), true],
    ["turn", waiting, true],
  ]);
  // What came of Ada's orders is theirs alone, and `why` names the closing that it came of.
  const came = expect.stringMatching(
    /Your take came to nothing: .*\. Your take was carried out\.$/,
  );
  expect(adas[1]).toMatchObject({ category: "round", private: true, text: came });
  expect(JSON.stringify(bos)).not.toContain("came to nothing");
  expect(JSON.stringify(bos)).not.toContain(PLANTED);
  const why = await call("play_why", { token: ada.token, eventIds: adas[1]!.eventIds });
  expect(why.value.events[0].why.causes).toMatchObject([{ category: "round", text: closing }]);

  const { token } = (await call("shared_join")).value;
  expect(await turnOf(token)).toMatchObject({ round: 2, asked: false, of: 2 });
  expect(JSON.stringify(await give(token, [], 2))).toContain("not-ordering");
  for (const player of [ada, bo])
    expect((await give(player.token, [], 2)).outcome).toMatchObject({ status: "committed" });
  await expect.poll(rounds).toBe("1,2,3");
  expect(await turnOf(token)).toMatchObject({ round: 3, asked: true, of: 3 });
  expect((await give(token, [], 3)).outcome).toMatchObject({ status: "committed" });
});
