// test-tier: 1
// test-seconds: 40
// test-claim: A guest away from a place they claimed gets one signal that its claim is about to lapse, in their morning, though nothing else happens there. A change of the clock's speed does not age the warning, and a lost signal is not sent again once the claim is over.
// test-reason: The claim is world state, its warning comes from the world's clock alone, and the cron's database query must still find the member.

import { encodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { HOUR, MINUTE, nightTown, URL_ } from "./night-town.js";

it("tells once of a claim about to lapse, though nothing else happens", async () => {
  const lapse = { afterMs: 60_000, warnMs: 50_000, tending: ["keep"] };
  const town = await nightTown(9, lapse);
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

it("keeps when a warning began through a change of speed, and tells of no claim that is over", async () => {
  const lapse = { afterMs: 400 * HOUR, warnMs: 300 * HOUR, tending: ["keep"] };
  const town = await nightTown(9, lapse);
  const { call, ada, sql, sweep, begun } = town;
  const { feed, register } = await town.teller(URL_);
  town.answers(feed.createWebhookHandler());
  await call("shared_commons", { token: ada.token, kind: "claim" });
  const [{ lapsesAt }] = (await call("shared_look", { token: ada.token })).value.claims;
  await call("news", { token: ada.token, kinds: ["claim"] });
  await register(ada.token);
  // The world's clock as an operator's change leaves it, `leftMs` before the lapse.
  const clock = async (speed: number, after: number, leftMs: number) => {
    const policy = {
      schemaVersion: 1,
      version: 9n,
      running: true,
      simulationAnchor: BigInt(lapsesAt) - BigInt(leftMs),
      wallAnchor: BigInt(begun + after),
      simulationMillisecondsPerWallMillisecond: speed,
      catchUpCapMs: 86_400_000n,
    };
    const node = JSON.stringify(encodeCanonicalNode(policy));
    // The clock is what the journal last says it is, so an event long read says so.
    const { worldId } = town.world.scope;
    await sql(
      `SET session_replication_role = replica;
       UPDATE clockgrove.events SET event_type = 'ClockPolicyChanged', payload = '{"clockPolicy":${node}}'
        WHERE world_id = '${worldId}' AND partition_sequence = 1;
       UPDATE clockgrove.partition_states SET clock_policy = '${node}' WHERE world_id = '${worldId}'`,
    );
  };
  const since = () =>
    sql("SELECT told #>> '{claim,happenedAt}' FROM clockgrove.member_news_signals");

  // An hour at 60 times the speed is 60 hours of the world's, and the warning is still an hour old.
  await clock(60, 5 * MINUTE, 300 * HOUR);
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await town.decided()).toBe("delayed:quiet_hours");
  const began = await since();
  expect(began).toBe(new Date(begun + 5 * MINUTE).toISOString());
  await clock(1, 65 * MINUTE, 240 * HOUR);
  town.receives(async () => 503);
  expect(await sweep(2 * HOUR + 5 * MINUTE)).toHaveLength(1);
  expect(await since()).toBe(began);
  // That post failed, and the claim lapses before the next: her account warns of it no more.
  await clock(1, 2 * HOUR + 6 * MINUTE, 0);
  expect(await sweep(2 * HOUR + 11 * MINUTE)).toEqual([]);
  expect(
    await sql("SELECT count(*) FROM clockgrove.member_news_addresses WHERE signal_id IS NOT NULL"),
  ).toBe("0");
}, 60_000);
