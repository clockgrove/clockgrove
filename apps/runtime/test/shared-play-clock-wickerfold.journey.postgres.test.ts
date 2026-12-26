// test-tier: 1
// test-seconds: 60
// test-claim: Friends tend separate plots across visits to a private Wickerfold and reach morning only after both sleep.
// test-reason: Guest commands and the pending sleep must survive a Worker restart against real PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { type Call, HAWTHORN, HOUR, STILE, serving, wickerfold } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

async function act(call: Call, token: string, tool: string, fields: object) {
  let reply = await call(tool, { token, ...fields });
  while (reply.value.outcome?.code === "world_catching_up") {
    reply = await call("shared_retry", { token, retry: reply.value.outcome.retry });
  }
  expect(reply, tool).toMatchObject({ error: false, value: { outcome: { status: "committed" } } });
  return reply.value.outcome;
}

it("keeps the night between friends' visits until both sleep", { timeout: 240_000 }, async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-friends-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(
      fixture,
      bundleLocalWorker(directory),
      wickerfold,
      path.join(directory, "games"),
    );
    const clock = async (worldId: string) =>
      Number(
        await truthOf(fixture)(
          `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id='${worldId}'`,
        ),
      );
    const morning = { until: "morning" };
    const { worldId, token, friendToken } = await serve("provision", async (_, call) => {
      const mine = (await call("start_world", { entry: "invited", time: "play" })).value;
      const {
        token,
        invitation,
        world: { worldId },
      } = mine;
      await act(call, token, "shared_commons", { kind: "plot-claim", plotId: STILE });
      expect(await clock(worldId)).toBe(160_000);
      await act(call, token, "shared_sleep", { until: "01:00" });
      expect(await clock(worldId)).toBe(HOUR);

      const friend = (await call("enter_world", { invitation, allowSkip: false })).value;
      expect(friend.as).toBe("play");
      await act(call, token, "shared_commons", { kind: "plot-water", plotId: STILE, quantity: 1 });
      expect(await clock(worldId)).toBe(HOUR + 180_000);
      const held = await act(call, token, "shared_sleep", morning);
      expect(held.waitingFor).toEqual([friend.personaId]);
      expect(await clock(worldId)).toBe(HOUR + 180_000);
      return { worldId, token, friendToken: friend.token };
    });

    await serve("resume", async (_, call) => {
      expect(await clock(worldId)).toBe(HOUR + 180_000);
      // A minute claiming the other bed fits inside the three minutes of watering.
      await act(call, friendToken, "shared_commons", { kind: "plot-claim", plotId: HAWTHORN });
      expect(await clock(worldId)).toBe(HOUR + 180_000);
      await act(call, friendToken, "shared_commons", {
        kind: "plot-water",
        plotId: HAWTHORN,
        quantity: 1,
      });
      expect(await clock(worldId)).toBe(HOUR + 240_000);
      const dawn = await act(call, friendToken, "shared_sleep", morning);
      expect(dawn.simulationTime).toBe(String(6 * HOUR));
      expect(await clock(worldId)).toBe(6 * HOUR);
      await act(call, token, "shared_commons", { kind: "plot-water", plotId: STILE, quantity: 1 });
      expect(await clock(worldId)).toBe(6 * HOUR + 180_000);
    });
  });
});
