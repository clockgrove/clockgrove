// test-tier: 1
// test-seconds: 25
// test-claim: File admission uses one connection and four exchanges, storage holds no transaction and erasure uses bounded trips.
// test-reason: Observe a Worker through a delayed PostgreSQL transport.
import { expect, it } from "vitest";
import { sweepPlayerMedia } from "../src/expired-media.js";
import { withHyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { mediaWorld } from "./media-world.js";
import { standInMedia } from "./player-media-stand-in.js";
import { connectionString } from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it("admits files in four trips and erases them in bounded trips", async () => {
  const uploads = standInMedia(() => "A lamp.");
  let connection = "";
  const trips: RoundTrip[] = [];
  let count = 0;
  let measuring = false;
  const reset = () => {
    trips.length = count = 0;
    measuring = true;
  };
  const check = uploads.playerMedia.slot.fetch;
  const samples: number[][] = [];
  uploads.playerMedia.slot.fetch = async (request) => {
    measuring = false;
    samples.push([new Set(trips.map((t) => t.connection)).size, count]);
    expect(trips.map((t) => t.statement)).toEqual(
      ["check_caller", "issue_media_upload", "begin_player_media", "admit_space_usage"].map(
        (name) => expect.stringContaining("clockgrove." + name + "("),
      ),
    );
    return check(request);
  };
  await mediaWorld(
    uploads,
    {
      level: "full",
      recording: { becomes: "a tape", needsPlayer: true, perVisitor: 2, worldTotal: 4 },
      photograph: { becomes: "a print", needsLight: true, perVisitor: 6, worldTotal: 8 },
    },
    async ({ live, media, send, sql }) => {
      const player = live.player.credential;
      const status = await media(player, "status");
      const agree = (status.body.notice as { version: string }).version;
      expect((await media(player, "consent", { agree })).status).toBe(200);
      const db = await sql("SELECT quote_ident(current_database())");
      await sql(`ALTER DATABASE ${db} CONNECTION LIMIT 0`);
      try {
        expect(await send(player, "offline")).toMatchObject({
          status: 503,
          body: { error: "inspector_unavailable" },
        });
      } finally {
        await sql(`ALTER DATABASE ${db} CONNECTION LIMIT -1`);
      }
      const put = uploads.playerMedia.bucket.put;
      const transactions: string[] = [];
      uploads.playerMedia.bucket.put = async (key, value, options) => {
        transactions.push(
          await sql(
            "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction' AND usename='clockgrove_runtime'",
          ),
        );
        await put(key, value, options);
      };
      const erased: number[] = [];
      const remove = uploads.playerMedia.bucket.delete;
      let concurrent = 0;
      let peak = 0;
      uploads.playerMedia.bucket.delete = async (key) => {
        peak = Math.max(peak, ++concurrent);
        try {
          await remove(key);
        } finally {
          concurrent--;
        }
      };
      const sweeps: number[] = [];
      const sweep = () =>
        withHyperdrivePostgreSqlClient(connection, (client) =>
          sweepPlayerMedia((run) => run(client), uploads.playerMedia.bucket),
        );
      const measure = uploads.playerMedia.slot.fetch;
      uploads.playerMedia.slot.fetch = async (request) => {
        // Simulate losing idle sessions while the checker runs.
        await sql(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND state='idle' AND usename='clockgrove_runtime'",
        );
        return measure(request);
      };
      for (let i = 0; i < 3; i++) {
        reset();
        const kind = i === 2 ? "sound" : "photo";
        const answer = await send(player, "picture".repeat(32000), { kind });
        expect(answer.body).toMatchObject({ upload: { state: "passed", kind } });
        const item = (answer.body.upload as { item: string }).item;
        reset();
        expect((await media(player, "erase", { item })).status).toBe(200);
        measuring = false;
        erased.push(count);
        if (i !== 1) {
          expect(uploads.files.size).toBe(i === 0 ? 1 : 2);
          reset();
          await sweep();
          measuring = false;
          sweeps.push(count);
          expect(uploads.files.size).toBe(0);
        }
      }

      expect(samples).toEqual([
        [1, 4],
        [1, 4],
        [1, 4],
      ]);
      expect(transactions).toEqual(["0", "0", "0"]);
      expect(new Set(erased).size).toBe(1);
      expect(sweeps).toEqual([4, 4]);
      expect(peak).toBe(2);

      // Lose the item insert after storage succeeded, then run the ordinary recovery page.
      uploads.playerMedia.slot.fetch = check;
      await sql(
        "ALTER TABLE clockgrove.media_items ADD CONSTRAINT no_save CHECK(state <> 'kept') NOT VALID",
      );
      expect((await send(player, "unsaved")).body.upload).not.toMatchObject({ state: "passed" });
      expect(uploads.files.size).toBe(1);
      expect(
        await sql("SELECT job FROM clockgrove.player_media_checks WHERE state='pending'"),
      ).toBe([...uploads.files.keys()][0]);
      await sql(
        "ALTER TABLE clockgrove.media_items DROP CONSTRAINT no_save; UPDATE clockgrove.player_media_checks SET expires_at=now() WHERE state='pending'",
      );
      uploads.state.down = true;
      await sweep();
      expect(uploads.files.size).toBe(1);
      expect(await sql("SELECT attempts FROM clockgrove.player_media_removals")).toBe("1");
      uploads.state.down = false;
      await sql("UPDATE clockgrove.player_media_removals SET next_at=now()");
      await sweep();
      expect(uploads.files.size).toBe(0);

      // Another writer fills the player's places while the file is checked.
      uploads.playerMedia.slot.fetch = async (request) => {
        await sql(`INSERT INTO clockgrove.media_items(tenant_id,world_id,item_id,principal_id,kind,state,words)
 SELECT tenant_id,world_id,gen_random_uuid(),principal_id,'photo','words','lamp' FROM clockgrove.media_consents CROSS JOIN generate_series(1,6)`);
        return check(request);
      };
      expect((await send(player, "late")).body.upload).toMatchObject({
        state: "refused",
        outcome: "player-limit",
      });
      await sweep();
      expect(uploads.files.size).toBe(0);
      expect(await sql("SELECT count(*) FROM clockgrove.player_media_removals")).toBe("0");
    },
    {},
    undefined,
    (source) => ({
      ...source,
      withLoopbackTransport(operation, options) {
        return source.withLoopbackTransport(async (port) => {
          const proxy = await distantDatabase(port, {
            delayMs: 20,
            distant: () => measuring,
            sent: wire(trips, () => count++),
          });
          connection = connectionString({
            ...source.environment,
            PGPORT: String(proxy.port),
            PGPASSWORD: source.environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
          });
          try {
            return await operation(proxy.port);
          } finally {
            await proxy.close();
          }
        }, options);
      },
    }),
  );
});
