// test-tier: 1
// test-seconds: 37
// test-claim: A timed danger warns and harms only opted-in needs characters, including a dog.
// test-reason: The served clock, private perceptions and journal replay must agree across advances.
import { decodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { decodeStored, storedState } from "./stored-state.js";
import { truthOf } from "./world-fixture.js";

it("warns residents and animals in their own rooms and harms those who stay", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  for (const residents of [true, false]) {
    const running = await start(String(residents), true, undefined, {
      dog: true,
      time: "either",
      modelsOff: true,
      steadyWeather: true,
      policy: {
        livingOnly: true,
        harm: true,
        maximumPlayers: 4,
        playerNeeds: {
          dangers: ["beacon.hall", "beacon.gallery"].map((spaceId, i) => ({
            spaceId,
            ...(residents && { residents }),
            warnings: [
              { afterMs: 0, text: i ? "Smoke." : "Fog." },
              { afterMs: 2000, text: "Leave!" },
            ],
            fatalAfterMs: 4000,
          })),
        },
      },
    });
    const { world } = running;
    const journal = journalOf(running);
    // worlds/fixture/resources/policies/clock.json starts the lighthouse at 100000.
    async function advance(elapsed: number) {
      const throughMs = 100_000 + elapsed;
      for (;;) {
        const response = await fetch(world.clock.advance, {
          method: "POST",
          headers: {
            authorization: `Bearer ${world.owner.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...world.scope, throughMs }),
        });
        const result = (await response.json()) as { complete: boolean; simulationTime: string };
        expect(response.status).toBe(200);
        if (result.complete) {
          expect(result.simulationTime).toBe(String(throughMs));
          return;
        }
      }
    }
    const sql = truthOf(running.fixture as never);
    const warnings = async (worldId = world.scope.worldId) =>
      JSON.parse(
        await sql(`SELECT coalesce(json_agg(json_build_object('actor_id',actor_id,'warning',payload#>>'{perceived,dangerWarning}') ORDER BY actor_id,actor_sequence),'[]')
 FROM clockgrove.cognitive_events WHERE world_id='${worldId}' AND payload#>'{perceived,dangerWarning}' IS NOT NULL`),
      );
    const pendingWarnings = (worldId?: string) => expect.poll(() => warnings(worldId));
    const exposures = async () =>
      (await journal.events())
        .filter((e) => e.type === "wellbeing.integrated")
        .map(
          (e) =>
            (
              decodeCanonicalNode(e.payload.kernelEvent) as {
                payload: { objectId: string; health: number; dangerWarning?: string };
              }
            ).payload,
        );
    const harm = async () =>
      (await exposures()).filter((e) => e.health === 0).map((e) => e.objectId);
    await advance(1000);
    expect((await exposures()).filter((e) => e.dangerWarning).map((e) => e.dangerWarning)).toEqual(
      residents ? ["Fog.", "Smoke."] : [],
    );
    await pendingWarnings().toEqual(
      residents
        ? [
            { actor_id: "beacon.master", warning: "Fog." },
            { actor_id: "beacon.pilot", warning: "Smoke." },
          ]
        : [],
    );
    expect(await harm()).toEqual([]);
    await advance(4000);
    await pendingWarnings().toEqual(
      residents
        ? [
            { actor_id: "beacon.master", warning: "Fog." },
            { actor_id: "beacon.master", warning: "Leave!" },
            { actor_id: "beacon.pilot", warning: "Smoke." },
            { actor_id: "beacon.pilot", warning: "Leave!" },
          ]
        : [],
    );
    expect(await harm()).toEqual(residents ? ["beacon.master", "beacon.pilot"] : []);
    await journal.replays();
    if (residents) {
      const { call } = running;
      const born = await call("play_start", { entry: "invited", time: "play" });
      expect(born.error, born.value.error).toBe(false);
      const { token, world: mine } = born.value;
      expect(mine.worldId).not.toEqual(world.scope.worldId);
      let reply = (await call("play_act", { token, action: { kind: "sleep", minutes: 5 } })).value;
      while (reply.outcome?.status === "pending")
        reply = (await call("play_act", { token, retry: reply.outcome.retry })).value;
      expect(reply.outcome?.status, reply.error ?? reply.outcome?.code).toBe("committed");
      await pendingWarnings(mine.worldId).toEqual(await warnings());
      const { state } = decodeStored(
        JSON.parse(
          await sql(
            `SELECT ${storedState()} FROM clockgrove.partition_states WHERE world_id='${mine.worldId}'`,
          ),
        ),
      );
      expect(state.wellbeing?.entries.map((e) => [e.objectId, e.danger?.next])).toEqual([
        ["beacon.master", null],
        ["beacon.pilot", null],
      ]);
    }
  }
});
