// test-tier: 1
// test-seconds: 45
// test-claim: Recovery brings a guest across once without advancing a sleeping neighbour’s place.
// test-reason: Stops and starts workerd on both sides of real Queue delivery with the same PostgreSQL history.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/contracts";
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
import { guestTool } from "./guest-world-probe.js";
import { truthOf } from "./world-fixture.js";

const departure = `dispatch_id IN (SELECT command_id || ':dispatch:world-reactions'
  FROM clockgrove.events WHERE event_type = 'place.departed')`;
const arrivals = `SELECT count(*) || '/' || count(*) FILTER (WHERE space_id = 'beacon.tower'
  AND causation_id IN (SELECT event_id FROM clockgrove.events WHERE event_type = 'place.departed'))
  FROM clockgrove.events WHERE event_type = 'place.arrived'`;

for (const scenario of ["local", "deployed", "sleep", "private"]) {
  const hosted = scenario === "deployed";
  const title =
    scenario === "sleep"
      ? "recovers a crossing without acting for a sleeping guest after restart"
      : scenario === "private"
        ? "brings a private world's player across once after restart, and they act on there"
        : `finishes a lone crossing once after restart through the ${scenario} Worker`;
  it(title, async ({ onTestFinished }) => {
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
        ...(scenario === "private" && { policy: { livingOnly: true, privateGuests: true } }),
        behavior: {
          places: [
            {
              placeId: "beacon.below",
              spaces: ["beacon.gallery", "beacon.hall", "beacon.store"],
            },
            { placeId: "beacon.above", spaces: ["beacon.tower"] },
          ],
        },
      });
      const status = () =>
        sql(
          `SELECT status || '/' || (consumed_at IS NOT NULL)::text FROM clockgrove.event_dispatches WHERE ${departure}`,
        );
      let token = "";
      try {
        token = (await call(scenario === "private" ? "play_start" : "play_join")).value.token;
        const go = async (exit: string) =>
          (await call("play_act", { token, action: { kind: "go", exit } })).value;
        expect((await go("north")).look.place.id).toBe("beacon.gallery");
        const crossed = await go("up");
        expect(crossed.outcome).toMatchObject({
          status: "committed",
          crossing: { spaceId: "beacon.tower" },
        });
        // The passage answers with a token for the place ahead.
        token = crossed.token ?? token;
        if (scenario === "sleep") {
          // One guest stays awake so departure cannot release the other guest's wait.
          const { personaId } = (await call("play_join", { name: "Cy" })).value;
          const guest = (await call("play_join", { name: "Bo" })).value;
          const nap = await call("play_act", {
            token: guest.token,
            action: { kind: "sleep", minutes: 60 },
          });
          expect(nap.value.outcome).toMatchObject({
            status: "committed",
            waitingFor: [personaId],
          });
        }
        await expect.poll(status).toBe("delivered/false");
      } finally {
        await close();
      }
      expect(await sql(arrivals)).toBe("0/0");
      const source = () =>
        sql(`SELECT jsonb_build_array(revision, simulation_time, clock_policy)
        FROM clockgrove.partition_states WHERE partition_id IN
          (SELECT partition_id FROM clockgrove.events WHERE event_type='place.departed')`);
      const before = scenario === "sleep" ? await source() : undefined;
      if (before !== undefined)
        expect(decodeCanonicalNode(JSON.parse(before)[2])).toMatchObject({
          skip: [{ until: expect.any(BigInt) }],
        });
      // Restore the local row to the commit-before-send window. Hosted loses the sent message.
      await sql(`UPDATE clockgrove.event_dispatches SET next_attempt_at = now()
      ${hosted ? "" : ", status='pending', settled_at=NULL, attempts=0, lease_owner=NULL"} WHERE ${departure}`);
      // The lone crossings also lose the acknowledgement and must survive redelivery.
      if (scenario !== "sleep")
        await sql(`CREATE FUNCTION hold_ack() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'stop before consumption' USING ERRCODE='40001'; END $$;
      CREATE TRIGGER hold_ack BEFORE UPDATE ON clockgrove.event_dispatches FOR EACH ROW
        WHEN (NEW.consumed_at IS NOT NULL) EXECUTE FUNCTION hold_ack()`);
      const workerScript = hosted
        ? await bundleLocalWorker(await mkdtemp(join(work, "hosted-")), HOSTED_ENTRY)
        : await local;
      const resume = async (check: (origin: string) => Promise<void>) => {
        const stop = Promise.withResolvers<void>();
        const ready = Promise.withResolvers<string>();
        const running = runLocalWorld(
          {
            pack: join(work, "lighthouse"),
            privateGameDirectory: join(work, "state"),
            port: 0,
            sessionMs: 60_000,
            workerScript,
            database: { fixture, mode: "resume" },
          },
          ({ origin }) => ready.resolve(origin),
          stop.promise,
          "",
        );
        try {
          await check((await Promise.race([running, ready.promise]))!);
        } finally {
          stop.resolve();
          await running;
        }
      };
      await resume(async () => {
        await expect.poll(() => sql(arrivals)).toBe("1/1");
        await expect.poll(status).toBe(scenario === "sleep" ? "delivered/true" : "delivered/false");
      });
      if (before !== undefined) {
        expect(await source()).toBe(before);
      } else {
        await sql(`DROP TRIGGER hold_ack ON clockgrove.event_dispatches;
      UPDATE clockgrove.event_dispatches SET next_attempt_at=now() WHERE ${departure}`);
        await resume(async (origin) => {
          await expect.poll(status).toBe("delivered/true");
          if (scenario !== "private") return;
          const said = await guestTool(origin, "play_act", {
            token,
            action: { kind: "say", text: "Still here." },
          });
          expect(JSON.parse((said.content as { text: string }[])[0]!.text)).toMatchObject({
            outcome: { status: "committed" },
            look: { place: { id: "beacon.tower" } },
          });
        });
      }
      expect(await sql(arrivals)).toBe("1/1");
    });
  });
}
