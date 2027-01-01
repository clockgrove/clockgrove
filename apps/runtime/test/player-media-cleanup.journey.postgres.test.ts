// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: The recovery cron cleans abandoned player objects from the world bucket without an upload service or a returning player.
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { playerMediaStore } from "../src/player-media-store.js";
import { withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("drains expired checks on the recovery cron while leaving an active upload alone", async () => {
  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    const connect = <T>(run: (client: PostgreSqlClient) => Promise<T>) =>
      withClient(owner.fixture.environment, run);
    const store = playerMediaStore(connect, owner.scope, 100);
    const begin = async () => {
      const job = await store.begin("principal-outsider", "photo", "invited", 20);
      if (!job) throw new Error("check refused");
      return job;
    };
    const orphan = await begin();
    const unanswered = await begin();
    const active = await begin();
    const put = async (job: string) => {
      const key = `player-media/${job}`;
      expect(await owner.request("/artifacts", { op: "corrupt", key, text: "clean" })).toEqual({
        status: 200,
        body: { corrupted: key },
      });
    };
    const keys = async () => {
      const { body } = await owner.request("/artifacts", { op: "keys" });
      return (body as string[]).filter((key) => key.startsWith("player-media/")).sort();
    };
    expect(await store.write(orphan, "principal-outsider", () => put(orphan))).toBe(true);
    await expect(
      store.finish(orphan, "principal-outsider", 5, {
        result: "file",
        async record() {
          throw new Error("record failed");
        },
      }),
    ).rejects.toThrow("record failed");
    await put(unanswered);
    await put(active);
    expect(await keys()).toEqual(
      [orphan, unanswered, active].map((id) => `player-media/${id}`).sort(),
    );
    await owner.sql(`UPDATE clockgrove.player_media_checks SET expires_at=now()
      WHERE job IN ('${orphan}', '${unanswered}')`);
    await owner.reconcileDispatches();
    expect(await keys()).toEqual([`player-media/${active}`]);
    expect(await owner.sql("SELECT job FROM clockgrove.player_media_checks")).toBe(active);
    expect(await owner.sql("SELECT count(*) FROM clockgrove.player_media_removals")).toBe("0");
    expect((await store.report()).chargedMicrousd).toBe(60);
  });
});
