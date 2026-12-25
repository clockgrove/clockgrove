// test-tier: 1
// test-seconds: 20
// test-claim: A guest away from a place they claimed gets one signal that its claim is about to lapse, in their morning, though nothing else happens there.
// test-reason: The claim is world state, its warning comes from the world's clock alone, and the cron's database query must still find the member.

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
