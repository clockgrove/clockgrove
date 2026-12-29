// test-tier: 1
// test-seconds: 30
// test-claim: A lone play-time guest arrives once across a lost publication and a lost acknowledgement.
// test-reason: Stops and starts workerd on both sides of real Queue delivery with the same PostgreSQL history.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import {
  bundleLocalWorker,
  HOSTED_ENTRY,
  type LocalDatabaseFixture,
  runLocalWorld,
} from "../local/world.js";
import { startWorld } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

const departure = `dispatch_id IN (SELECT command_id || ':dispatch:world-reactions'
  FROM clockgrove.events WHERE event_type = 'place.departed')`;
const arrivals = `SELECT count(*) || '/' || count(*) FILTER (WHERE space_id = 'beacon.tower'
  AND causation_id IN (SELECT event_id FROM clockgrove.events WHERE event_type = 'place.departed'))
  FROM clockgrove.events WHERE event_type = 'place.arrived'`;

for (const hosted of [false, true])
  it(`finishes a lone crossing once after restart through the ${hosted ? "deployed" : "local"} Worker`, async ({
    onTestFinished,
  }) => {
    const work = await mkdtemp(join(tmpdir(), "crossing-"));
    onTestFinished(() => rm(work, { recursive: true, force: true }));
    const local = bundleLocalWorker(work);
    await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
      const sql = truthOf(fixture);
      const { call, close } = await startWorld(work, local, true, undefined, {
        database: { fixture, mode: "provision", manualReactions: true },
        time: "play",
        steadyWeather: true,
        modelsOff: true,
        behavior: {
          places: [
            { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall", "beacon.store"] },
            { placeId: "beacon.above", spaces: ["beacon.tower"] },
          ],
        },
      });
      const status = () =>
        sql(
          `SELECT status || '/' || (consumed_at IS NOT NULL)::text FROM clockgrove.event_dispatches WHERE ${departure}`,
        );
      try {
        const { token } = (await call("play_join")).value;
        const go = async (exit: string) =>
          (await call("play_act", { token, action: { kind: "go", exit } })).value;
        expect((await go("north")).look.place.id).toBe("beacon.gallery");
        expect((await go("up")).outcome).toMatchObject({
          status: "committed",
          crossing: { spaceId: "beacon.tower" },
        });
        await expect.poll(status).toBe("delivered/false");
      } finally {
        await close();
      }
      expect(await sql(arrivals)).toBe("0/0");
      // Restore the local row to the commit-before-send window. Hosted loses the sent message.
      // Hold consumption after the owner commits, so another replacement must deliver it again.
      await sql(`UPDATE clockgrove.event_dispatches SET next_attempt_at = now()
      ${hosted ? "" : ", status='pending', settled_at=NULL, attempts=0, lease_owner=NULL"} WHERE ${departure};
      CREATE FUNCTION hold_ack() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'stop before consumption' USING ERRCODE='40001'; END $$;
      CREATE TRIGGER hold_ack BEFORE UPDATE ON clockgrove.event_dispatches FOR EACH ROW
        WHEN (NEW.consumed_at IS NOT NULL) EXECUTE FUNCTION hold_ack()`);
      const workerScript = hosted
        ? await bundleLocalWorker(await mkdtemp(join(work, "hosted-")), HOSTED_ENTRY)
        : await local;
      const resume = async (check: () => Promise<void>) => {
        const stop = Promise.withResolvers<void>();
        const ready = Promise.withResolvers<void>();
        const running = runLocalWorld(
          {
            pack: join(work, "lighthouse"),
            privateGameDirectory: join(work, "state"),
            port: 0,
            sessionMs: 60_000,
            workerScript,
            database: { fixture, mode: "resume" },
          },
          () => ready.resolve(),
          stop.promise,
          "",
        );
        try {
          await Promise.race([running, ready.promise]);
          await check();
        } finally {
          stop.resolve();
          await running;
        }
      };
      await resume(async () => {
        await expect.poll(() => sql(arrivals), { timeout: 10_000 }).toBe("1/1");
        await expect.poll(status).toBe("delivered/false");
      });
      await sql(`DROP TRIGGER hold_ack ON clockgrove.event_dispatches;
      UPDATE clockgrove.event_dispatches SET next_attempt_at=now() WHERE ${departure}`);
      await resume(async () => {
        await expect.poll(status, { timeout: 10_000 }).toBe("delivered/true");
      });
      expect(await sql(arrivals)).toBe("1/1");
    });
  });
