// test-tier: 1
// test-seconds: 18.4
// test-claim: A guest away from a place they claimed gets one signal that its claim is about to lapse, in their morning, though nothing else happens there. A change of the clock's speed makes the warning neither older nor newer, and a lost signal is not sent again once the claim is over: the next claim due is told of once, under an id of its own.
// test-reason: The claim is world state, its warning comes from the world's clock alone, and the cron's database query must still find the member.

import { encodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { HOUR, MINUTE, nightTown, URL_ } from "./night-town.js";

it.concurrent("tells once of a claim about to lapse, though nothing else happens", async ({
  onTestFinished,
}) => {
  const lapse = { afterMs: 60_000, warnMs: 50_000, tending: ["keep"] };
  const town = await nightTown(onTestFinished, 9, lapse);
  const { world, call, ada, sql, sweep } = town;
  const { feed, register } = await town.teller(URL_);
  town.answers(feed.createWebhookHandler());
  const claimed = await call("shared_commons", { token: ada.token, kind: "claim" });
  expect(claimed.value.outcome, claimed.text).toMatchObject({ status: "committed" });
  const claims = async () => (await call("shared_look", { token: ada.token })).value.claims;
  const [{ lapsesAt }] = await claims();
  // One call lives through a bounded part of the time.
  const advance = async (throughMs: number) => {
    for (let calls = 0, complete = false; !complete; calls += 1) {
      expect(calls).toBeLessThan(20);
      const response = await fetch(world.clock.advance, {
        method: "POST",
        headers: {
          authorization: `Bearer ${world.owner.credential}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...world.scope, throughMs }),
      });
      const reached = (await response.json()) as { complete: boolean; simulationTime: string };
      expect(reached).toMatchObject({ simulationTime: expect.any(String) });
      complete = reached.complete;
    }
  };
  await call("news", { token: ada.token, kinds: ["claim"] });
  await register(ada.token);

  // Not due yet: nothing is told, and nothing waits.
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await town.decided()).toBe("");
  await advance(Number(lapsesAt) - 40_000);
  expect((await claims())[0].notice).toContain("lapses at");
  // Nothing has happened there since it was last looked at. The warning is found, and waits for her morning.
  await sql(
    `UPDATE clockgrove.member_news_places p SET looked_through = c.covered_head_sequence
       FROM clockgrove.partition_states c WHERE c.world_id = p.world_id AND c.space_id = p.space_id`,
  );
  expect(await sweep(20 * MINUTE)).toEqual([]);
  expect(await town.decided()).toBe("delayed:quiet_hours");
  expect(await sweep(2 * HOUR + 5 * MINUTE)).toHaveLength(1);
  // The same warning is told no more, a day later included.
  expect(await sweep(3 * HOUR)).toEqual([]);
  expect(await sweep(28 * HOUR)).toEqual([]);
}, 60_000);

type Clock = [speed: number, after: number, leftMs: number, slowed?: { worldLeftMs: number }];

/**
 * Sets the world's clock as an operator's changes, oldest first, leave it: each its speed from `after`
 * the night began, when `leftMs` were left to the lapse. A `slowed` place runs at half of it, and the
 * world's clock was ahead, with `worldLeftMs` left.
 */
const clockOf =
  ({ begun, sql, world }: Awaited<ReturnType<typeof nightTown>>, lapsesAt: string) =>
  async (...changes: Clock[]) => {
    const { worldId } = world.scope;
    const nodes = changes.map(([speed, after, leftMs, slowed], index) =>
      JSON.stringify(
        encodeCanonicalNode({
          schemaVersion: 1,
          version: BigInt(9 + index),
          running: true,
          simulationAnchor: BigInt(lapsesAt) - BigInt(slowed?.worldLeftMs ?? leftMs),
          wallAnchor: BigInt(begun + after),
          simulationMillisecondsPerWallMillisecond: speed,
          catchUpCapMs: 86_400_000n,
          ...(slowed && {
            pace: {
              speedPercent: 50,
              simulationAnchor: BigInt(lapsesAt) - BigInt(leftMs),
              wallAnchor: BigInt(begun + after),
            },
          }),
        }),
      ),
    );
    // The clock is what the journal last says it is, so events long read say so.
    await sql(
      `SET session_replication_role = replica;
       UPDATE clockgrove.events SET event_type = 'RuntimeNoOpAccepted'
        WHERE world_id = '${worldId}' AND event_type = 'ClockPolicyChanged';
       ${nodes
         .map(
           (node, index) => `UPDATE clockgrove.events SET event_type = 'ClockPolicyChanged',
             payload = '{"clockPolicy":${node}}'
              WHERE world_id = '${worldId}' AND partition_sequence = ${index + 1};`,
         )
         .join("\n")}
       UPDATE clockgrove.partition_states SET clock_policy = '${nodes.at(-1)}' WHERE world_id = '${worldId}'`,
    );
  };

it.concurrent("keeps when a warning began through a change of speed, and tells of no claim that is over", async ({
  onTestFinished,
}) => {
  const lapse = { afterMs: 400 * HOUR, warnMs: 300 * HOUR, tending: ["keep"] };
  const town = await nightTown(onTestFinished, 9, lapse);
  const { call, ada, sql, sweep, begun } = town;
  const { feed, register } = await town.teller(URL_);
  town.answers(feed.createWebhookHandler());
  await call("shared_commons", { token: ada.token, kind: "claim" });
  const [{ lapsesAt }] = (await call("shared_look", { token: ada.token })).value.claims;
  await call("news", { token: ada.token, kinds: ["claim"] });
  await register(ada.token);
  const clock = clockOf(town, lapsesAt);
  const since = () =>
    sql("SELECT told #>> '{claim,happenedAt}' FROM clockgrove.member_news_signals");

  // An hour at 60 times the speed is 60 hours of the world's, and the warning is still an hour old. The
  // place got there in its own time, slowed to 60 times from 120, not when the world's clock did.
  await clock([120, 0, 305 * HOUR, { worldLeftMs: 200 * HOUR }]);
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await town.decided()).toBe("delayed:quiet_hours");
  const began = await since();
  expect(began).toBe(new Date(begun + 5 * MINUTE).toISOString());
  await clock([1, 65 * MINUTE, 240 * HOUR]);
  town.receives(async () => 503);
  expect(await sweep(2 * HOUR + 5 * MINUTE)).toHaveLength(1);
  expect(await since()).toBe(began);
  // That post failed, and the claim lapses before the next: her account warns of it no more.
  await clock([1, 2 * HOUR + 6 * MINUTE, 0]);
  expect(await sweep(2 * HOUR + 11 * MINUTE)).toEqual([]);
  expect(
    await sql("SELECT count(*) FROM clockgrove.member_news_addresses WHERE signal_id IS NOT NULL"),
  ).toBe("0");
}, 60_000);

it.concurrent("tells nothing of a warning a day old, and of each claim due once, under its own id", async ({
  onTestFinished,
}) => {
  const lapse = { afterMs: 400 * HOUR, warnMs: 300 * HOUR, tending: ["keep"] };
  const town = await nightTown(onTestFinished, 9, lapse);
  const { call, ada, bo, sql, sweep } = town;
  const { feed, register } = await town.teller(URL_);
  town.answers(feed.createWebhookHandler());
  const commons = async (token: string, args: object) =>
    expect((await call("shared_commons", { token, ...args })).value.outcome).toMatchObject({
      status: "committed",
    });
  const lapsesAt = async () =>
    (await call("shared_look", { token: ada.token })).value.claims[0].lapsesAt as string;
  await commons(ada.token, { kind: "claim" });
  await commons(ada.token, { kind: "share", spaceId: "beacon.hall", personaId: bo.personaId });
  await call("news", { token: ada.token, kinds: ["claim"] });
  await register(ada.token);
  // Bo acts while the world is as young as it really is, not after days it would first live through.
  const tend = async (due: string) => {
    await clockOf(town, due)([1, 0, 400 * HOUR]);
    await commons(bo.token, { kind: "keep" });
  };
  // The warning began 25 hours before the night did, and the clock changed after she registered.
  const old = await lapsesAt();
  await clockOf(town, old)([1, -26 * HOUR, 301 * HOUR], [60, 5 * MINUTE, 270 * HOUR]);
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await town.decided()).toBe("");

  // Her co-owner tends it, and then it is due again.
  await tend(old);
  const first = await lapsesAt();
  await clockOf(town, first)([1, 2 * HOUR + MINUTE, 300 * HOUR]);
  town.receives(async () => 503);
  const [lost] = await sweep(2 * HOUR + 5 * MINUTE);
  expect(lost).toBeDefined();

  // Before the next try that happens once more.
  await tend(first);
  const second = await lapsesAt();
  expect(BigInt(second)).toBeGreaterThan(BigInt(first));
  await clockOf(town, second)([1, 2 * HOUR + 6 * MINUTE, 300 * HOUR]);
  town.receives(async () => 200);
  const posts = await sweep(2 * HOUR + 11 * MINUTE);
  expect(posts).toHaveLength(1);
  expect(posts[0]!.headers["webhook-id"]).not.toBe(lost!.headers["webhook-id"]);
  // Each is accounted for as its own, so nothing goes again once the first would be stale.
  expect(
    await sql(
      `SELECT count(*) || ',' || count(DISTINCT told #>> '{claim,eventId}') FROM clockgrove.member_news_signals
        WHERE decision ->> 'status' = 'approved'`,
    ),
  ).toBe("2,2");
  expect(await sweep(26 * HOUR + 3 * MINUTE)).toEqual([]);
  expect(await town.decided()).toBe("approved:allowed,approved:allowed");
}, 60_000);
