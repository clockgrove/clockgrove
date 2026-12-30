// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: expiry, surrender and player withdrawal retry failed bucket removals and leave live files alone.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { broughtObjectId } from "@clockgrove/kernel";
import { expect, it, onTestFinished } from "vitest";
import { expireKeptWorlds, recoverPlayerMedia, syncWithdrawals } from "../src/cloudflare-entry.js";
import { playerMediaStore } from "../src/player-media-store.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { openTown, packBirth, start, TOWN } from "./kept-world-fixture.js";
import { connectionString, holdCluster, testWorld, truthOf, withClient } from "./world-fixture.js";

it("recovers bucket deletions after retirement and player withdrawal", async () => {
  const db = await holdCluster((opened) => openTown(opened, 3));
  onTestFinished(() => db.close());
  const sql = truthOf(db.fixture);
  const pack = packBirth(
    await testWorld("../packages/simulator/test/fixtures/neutral/fixture/reference"),
  );
  const born = (id: string) => withClient(db.fixture.environment, (c) => start(c, pack, id));
  const { worldId } = await born("idle");
  const live = (await born("live")).worldId;
  const directory = await mkdtemp(join(tmpdir(), "expiry-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const files = join(directory, "player-media");
  await mkdir(files);
  async function keep(world: string, state: "file" | "pending" = "file") {
    const id = randomUUID();
    await sql(`INSERT INTO clockgrove.player_media_checks
      (tenant_id,world_id,job,sender,kind,mode,budget_world,ceiling,state,expires_at)
      VALUES ('${TOWN}','${world}','${id}','host','photo','invited','${world}',1,'${state}',
        CASE WHEN '${state}'='pending' THEN now()+interval '5 minutes' END)`);
    if (state === "file")
      await sql(`INSERT INTO clockgrove.media_items
        (tenant_id,world_id,item_id,principal_id,kind,state,words)
        VALUES ('${TOWN}','${world}','${id}','host','photo','kept','a garden')`);
    await writeFile(join(files, id), "clean");
    return id;
  }
  const expired = await keep(worldId);
  const make = worldMediaStore(
    (run) => withClient(db.fixture.environment, run),
    { tenantId: TOWN, worldId },
    100,
  );
  const radio = {
    holder: "host",
    medium: "sound",
    moment: "garden",
    limitMicrousd: 10,
    automatic: true,
    things: [broughtObjectId(expired)],
    allowed: async () => true,
  } as const;
  expect(
    (await make(radio, async () => ({ frame: Buffer.from("a garden"), spentMicrousd: 1 }))).status,
  ).toBe("made");
  await keep(worldId, "pending");
  const withdrawn = await keep(live);
  const survivor = await keep(live);
  const failing = new Set([`player-media/${expired}`, `player-media/${withdrawn}`]);
  const env = {
    HYPERDRIVE: { connectionString: connectionString(db.fixture.environment) },
    ARTIFACTS_BUCKET: {
      async delete(key: string) {
        if (failing.has(key)) throw new Error("bucket unavailable");
        await rm(join(directory, key), { force: true });
      },
    },
  } as unknown as Parameters<typeof expireKeptWorlds>[0];
  await sql(`UPDATE clockgrove_birth.kept_worlds SET played_at=now()-interval '2 years'
    WHERE world_id='${worldId}'`);
  expect((await expireKeptWorlds(env))?.worlds).toBe(1);
  expect(await sql("SELECT count(*) FROM clockgrove.world_media")).toBe("0");
  // Retirement has only one queue. No sender or abandoned ticket is copied into a second one.
  expect(
    await sql(
      "SELECT count(*) FROM pg_tables WHERE schemaname='clockgrove_birth' AND tablename='expired_media'",
    ),
  ).toBe("0");
  const store = playerMediaStore(
    (run) => withClient(db.fixture.environment, run),
    { tenantId: TOWN, worldId: live },
    0,
  );
  expect(await store.queue(withdrawn)).toBe(true);
  expect(await syncWithdrawals(env)).toMatchObject({ deleted: 1, left: 0 });
  expect(
    await sql(`SELECT principal_id || '/' || state FROM clockgrove.media_items
    WHERE item_id='${withdrawn}' AND words IS NULL`),
  ).toBe("host/erased");
  await recoverPlayerMedia(env);
  expect((await readdir(files)).sort()).toEqual([expired, withdrawn, survivor].sort());
  expect(await sql("SELECT count(*) FROM clockgrove.player_media_removals WHERE attempts=1")).toBe(
    "2",
  );
  failing.clear();
  await sql("UPDATE clockgrove.player_media_removals SET next_at=now()");
  await recoverPlayerMedia(env);
  expect(await readdir(files)).toEqual([survivor]);
  await sql(`UPDATE clockgrove_birth.kept_worlds SET surrendered=true WHERE world_id='${live}'`);
  expect((await expireKeptWorlds(env))?.worlds).toBe(1);
  await recoverPlayerMedia(env);
  expect(await readdir(files)).toEqual([]);
  for (const table of ["player_media_removals", "player_media_checks", "media_items"])
    expect(await sql("SELECT count(*) FROM clockgrove." + table)).toBe("0");
});
