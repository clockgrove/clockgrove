// test-tier: 1
// test-seconds: 64
// test-claim: Where time moves with play, an accepted act and a try that fails take their lengths, refusals, looks and talk take none, a wait ends at its time or at what the pack marks as rousing, and the record alone gives the clock.
// test-reason: An act's length passes from the guest's tool through the owner's steps to the stored clock and back into the answer.
import { computePayloadHash } from "@clockgrove/application";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { gold, guestScope, guestWorlds, pair, poster, scratch } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

const MINUTE = 60_000;
const over = { name: "Over", says: "Time is up.", result: "neither", others: "neither" };
/** A whole world that is one game, stopped once it has gone on for five minutes. */
const limited = {
  id: "limit",
  name: "Five minutes",
  about: "It stops.",
  players: { min: 1, max: 1 },
  start: { on: "world" },
  endings: [
    {
      ...over,
      id: "late",
      how: "Five minutes pass.",
      when: { is: "elapsed", ms: 5 * MINUTE },
      world: "stops",
    },
  ],
};
/** The pack's day: night begins halfway through it. */
const DAY = 40 * MINUTE;
const nightfall = {
  event: "environment.phase-changed",
  text: "The light goes, and you look up.",
};

it("moves time by each act's length and by nothing else", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const [either, play] = await Promise.all([
    start("either", true, undefined, {
      time: "either",
      dayLengthMs: BigInt(DAY),
      policy: { actLengths: { move: 2 * MINUTE }, rousing: [nightfall] },
    }),
    start("play", true, undefined, {
      time: "play",
      decisionAndTideIntervalMs: BigInt(2 * MINUTE),
      policy: { games: [limited] },
    }),
  ]);

  // A pack that says "play" gives no other clock; one that says "either" leaves it to the starter.
  expect(await play.call("play_start", { time: "own", entry: "one" })).toMatchObject({
    error: true,
    value: { status: 409, error: "time-not-offered" },
  });
  const { world, call, fixture } = either;
  const clockOf = async (worldId: string, database = fixture!) => {
    const row = JSON.parse(
      await truthOf(database as never)(
        `SELECT to_jsonb(row) FROM (SELECT s.clock_policy AS clock, s.simulation_time::text AS now, s.revision::text AS revision,
              (SELECT count(*)::int FROM clockgrove.events e WHERE e.world_id = s.world_id) AS events,
              (SELECT e.payload -> 'clockPolicy' FROM clockgrove.events e
                WHERE e.world_id = s.world_id AND e.event_type = 'ClockPolicyChanged'
                ORDER BY e.partition_sequence DESC LIMIT 1) AS recorded
         FROM clockgrove.partition_states s WHERE s.world_id = '${worldId}') row`,
      ),
    );
    // The last change on the record is the clock. There is none until something changes it.
    expect(row.clock).toEqual(row.recorded);
    const clock = row.clock && (decodeCanonicalNode(row.clock) as { simulationAnchor: bigint });
    return { ...row, clock };
  };
  // Compare the inserting transactions directly, including when a later rule rewrites the state.
  const saves = async (worldId: string): Promise<[string, number, string][]> =>
    JSON.parse(
      await truthOf(play.fixture! as never)(
        `SELECT json_agg(json_build_array(event_type,simulation_time,xmin) ORDER BY partition_sequence)
       FROM clockgrove.journal_events WHERE world_id='${worldId}'
         AND event_type IN ('ClockPolicyChanged','time.advanced','movement.region-exited','weather.changed')
         AND partition_sequence >= (SELECT max(partition_sequence) FROM clockgrove.journal_events
           WHERE world_id='${worldId}' AND event_type='ClockPolicyChanged')`,
      ),
    );
  /** How far going north moves the time of the world `started` there. */
  const north = async ({ call, fixture }: typeof play, started: object) => {
    const { token, world } = (await call("play_start", { entry: "one", ...started })).value;
    const before = await clockOf(world.worldId, fixture);
    const gone = await call("go", { token, exit: "north" });
    expect(gone.value.outcome).toMatchObject({ status: "committed" });
    const after = await clockOf(world.worldId, fixture);
    if (fixture === play.fixture) {
      const events = await saves(world.worldId);
      const change = events[0]!;
      expect(change[0]).toBe("ClockPolicyChanged");
      expect(events).toContainEqual(["time.advanced", Number(before.now) + MINUTE, change[2]]);
    }
    return Number(after.now) - Number(before.now);
  };
  expect(await north(play, {})).toBe(MINUTE);
  // A game's time limit is met by the time its player's acts take, and stops the world there.
  const timed = (await play.call("play_start", { entry: "one" })).value;
  const stopped = async (minutes: number) => {
    const nap = { token: timed.token, minutes, key: `nap-${minutes}` };
    const { outcome } = (await play.call("sleep", nap)).value;
    const { now, clock } = await clockOf(timed.world.worldId, play.fixture);
    expect([outcome.simulationTime ?? now, String(clock.simulationAnchor)]).toEqual([now, now]);
    return [outcome.code ?? outcome.status, clock.running];
  };
  expect(await stopped(4)).toEqual(["committed", true]);
  const steps = await saves(timed.world.worldId);
  const departures = steps.filter(([kind]) => kind === "movement.region-exited");
  expect(departures).toHaveLength(2);
  const [first, second] = departures;
  expect(new Set([steps[0]![2], first![2], second![2]]).size).toBe(3);
  expect(steps.slice(steps.indexOf(first!) + 1, steps.indexOf(second!))).toContainEqual([
    "weather.changed",
    steps[0]![1] + 2 * MINUTE,
    expect.any(String),
  ]);
  expect(await stopped(1)).toEqual(["committed", false]);
  expect(await stopped(2)).toEqual(["world-over", false]);
  expect((await play.call("play_games", { token: timed.token })).value.over).toBe("game-1");
  // The choice is the world's from birth: its key gives the same world, or none with another clock.
  expect(await north(either, { time: "own" })).toBe(0);

  const guest = (await call("play_start", { key: "mine" })).value.token;
  const mine = (await call("play_start", { token: guest, key: "mine", time: "play" })).value;
  const { token } = mine;
  expect(await call("play_start", { token, key: "mine", time: "own" })).toMatchObject({
    error: true,
    value: { status: 409, error: "key-used" },
  });
  const post = poster(world.origin);
  const scope = await guestScope(world.origin, token);
  const { worldId } = scope;
  const born = await clockOf(worldId!);
  let now = Number(born.now);
  /** Does `tool`, and expects the world's time to have moved by exactly `length`. */
  const takes = async (length: number, tool: string, args: object, outcome: object) => {
    const { value } = await call(tool, { token, ...args });
    expect(value.outcome, JSON.stringify([tool, value])).toMatchObject(outcome);
    await took(length, tool);
    return value.outcome;
  };
  const took = async (length: number, act: string) => {
    now += length;
    const after = await clockOf(worldId!);
    expect([Number(after.now), Number(after.clock.simulationAnchor)], act).toEqual([now, now]);
  };
  /** Does what no guest tool names, as a client does. */
  const send = async (attempt: Parameters<typeof visitorRequest>[2]) => {
    const seen = await post(
      "/v1/runtime/visitors/state",
      { remember: false, version: 1, ...scope },
      token,
    );
    const { body } = visitorRequest(
      scope as never,
      ((await seen.json()) as { command: unknown }).command,
      attempt,
    );
    return decodeCanonicalNode(await (await post("/v1/runtime/commands", body, token)).json());
  };
  const done = { status: "committed" };
  const refused = { status: "refused" };

  // An accepted act takes its kind's length, the engine's or the pack's.
  await takes(MINUTE, "attempt", { text: scratch }, { ...done, ruling: { changed: true } });
  await takes(2 * MINUTE, "go", { exit: "north" }, done);
  await takes(2 * MINUTE, "go", { exit: "south" }, done);
  // So does a try that fails: the referee rules on the hammer and the desk, and nothing changes.
  expect(await send({ kind: "referee", action: gold, ...pair })).toMatchObject({
    value: { status: "committed" },
    events: [
      { payload: { outcome: { changed: false }, effect: { transition: null } } },
      { type: "ClockPolicyChanged" },
    ],
  });
  await took(MINUTE, "a failed try");
  // What can't be done, fits no act here or wasn't understood takes no time.
  await takes(0, "attempt", { text: gold }, refused);
  await takes(0, "go", { exit: "nowhere" }, refused);
  await takes(0, "attempt", { text: "Make it disappear." }, refused);
  await takes(0, "attempt", { text: "Mark the moon." }, refused);

  // Talk takes no time, and whoever is there perceives it.
  const { token: friend, personaId: friendId } = (
    await call("play_join", { invitation: mine.invitation })
  ).value;
  const { people } = (await call("scene", { token })).value;
  await takes(0, "say", { text: "Good evening." }, done);
  await takes(0, "whisper", { personId: people[0].id, text: "Quietly now." }, done);
  await takes(0, "emote", { text: "holds up a shell." }, done);
  // A close look is seen too, though what it finds is the visitor's own.
  for (const kind of ["listen", "touch"] as const) {
    expect(await send({ kind: "sense", action: { kind } } as never)).toMatchObject({
      value: { status: "committed" },
    });
    await took(0, kind);
  }
  const [thing] = (await call("scene", { token })).value.things;
  await takes(0, "examine", { target: thing.id }, done);
  const { speech } = (await call("wait", { token: friend })).value;
  expect(speech.map(({ text }: { text: string }) => text)).toEqual([
    "Good evening.",
    "Quietly now.",
    "holds up a shell.",
    "stops to listen.",
    "feels around with their hands.",
  ]);
  // One player can't sleep the time of another away.
  await takes(0, "sleep", { minutes: 5 }, { ...done, waitingFor: [friendId] });
  await call("play_leave", { token: friend });
  await took(5 * MINUTE, "the last blocker leaves");

  // Reading takes no time and leaves nothing behind: a look, why something happened, and a recap.
  const [left] = (await call("wait", { token })).value.items;
  const before = await clockOf(worldId!);
  expect((await call("scene", { token })).value.place).toBeDefined();
  const { events } = (await call("play_why", { token, eventIds: left.eventIds })).value;
  expect(events).toMatchObject([{ eventId: left.eventIds[0], why: expect.anything() }]);
  const recap = await post("/v1/runtime/away-summary", { version: 1, ...mine.world }, token);
  expect(recap.status).toBe(200);
  expect(await clockOf(worldId!)).toEqual(before);

  // A wait passes the time it names, or ends when something the pack marks happens.
  const quiet = await takes(5 * MINUTE, "sleep", { minutes: 5 }, done);
  expect(quiet).toMatchObject({ simulationTime: String(now) });
  expect(quiet).not.toHaveProperty("roused");
  const dusk = DAY / 2 - (now % DAY);
  const roused = { ...done, simulationTime: String(now + dusk), roused: nightfall.text };
  await takes(dusk, "sleep", { minutes: 600, key: "dusk" }, roused);
  // Asked again, the same wait passes no more time and answers the same.
  await takes(0, "sleep", { minutes: 600, key: "dusk" }, roused);
  await takes(0, "sleep", { until: "teatime" }, { ...refused, code: "unknown-time" });
  await takes(DAY / 2, "sleep", {}, { ...done, roused: nightfall.text });
  // So it does once the clock has moved on since.
  await takes(0, "sleep", { minutes: 600, key: "dusk" }, roused);

  // A look taken while the world lives through a wait shows it once it has.
  const sleeping = takes(5 * MINUTE, "sleep", { minutes: 5 }, done);
  const asleepAt = String(now);
  while ((await clockOf(worldId!)).now === asleepAt);
  await call("scene", { token });
  const seen = await clockOf(worldId!);
  expect(BigInt(seen.now)).toBe(seen.clock!.simulationAnchor);
  await sleeping;

  // Both moves cost one interval. The second still happens at the new present.
  const other = (await call("play_join", { invitation: mine.invitation })).value.token;
  const from = now;
  const goes = async (who: string): Promise<object> => {
    const { outcome } = (await call("go", { token: who, exit: "north" })).value;
    return outcome.code === "world_command_conflict" ? goes(who) : outcome;
  };
  expect(await Promise.all([token, other].map(goes))).toMatchObject([done, done]);
  await took(2 * MINUTE, "two at once");
  const turns = await truthOf(fixture as never)(
    `SELECT string_agg((simulation_time - ${from})::text, ',' ORDER BY partition_sequence)
     FROM clockgrove.events WHERE world_id = '${worldId}' AND event_type = 'VisitorTransition'
       AND payload ->> 'kind' = 'moved' AND simulation_time >= ${from}`,
  );
  expect(turns).toBe(`0,${2 * MINUTE}`);

  // On the way back the second receipt shows elapsed time without either player's busy end.
  await takes(2 * MINUTE, "go", { token: other, exit: "south" }, done);
  const receipt = (await send({ kind: "move", exit: "south" })) as {
    events: { type: string; payload: { clockPolicy: unknown }; payloadHash: string }[];
  };
  await took(0, "return together");
  const { shared, ...visible } = (await clockOf(worldId!)).clock;
  expect(shared.busy).toHaveLength(2);
  const change = receipt.events.find(({ type }) => type === "ClockPolicyChanged")!;
  expect(change.payload.clockPolicy).toEqual(encodeCanonicalNode(visible));
  expect(change.payloadHash).toBe(computePayloadHash(change.payload));
  // Nor does its place in the journal tell how many private events stand before it.
  expect(change).not.toHaveProperty("partitionSequence");
  expect(change).not.toHaveProperty("streamSequence");

  // Nothing else moves this clock: not the town's control, and not the time that passes outside.
  const moved = await post(
    "/v1/runtime/clock/advance",
    { ...mine.world, spanMs: MINUTE },
    world.owner.credential,
  );
  expect(moved.ok).toBe(false);
  expect((await clockOf(worldId!)).now).toBe(String(now));

  // Waits, timed acts and a stopped game leave the state their record gives when replayed.
  for (const [{ world }, scope] of [
    [either, mine.world],
    [play, timed.world],
  ] as const) {
    const journal = async (body: object) => {
      const asked = { schemaVersion: 1, ...scope, ...body };
      const answer = await poster(world.origin)(
        "/v1/runtime/journal",
        asked,
        world.owner.credential,
      );
      return (await answer.json()) as Record<string, unknown>;
    };
    const { journalHead } = await journal({});
    expect(await journal({ replayTo: journalHead })).toMatchObject({
      replay: { status: "replayed", matchesLive: true },
    });
  }
});
