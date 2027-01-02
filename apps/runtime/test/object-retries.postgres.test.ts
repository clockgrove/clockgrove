// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: bucket failures remain visible and retryable without blocking later expired or forgotten objects, and the local host clears both on its schedule.

import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import localHost from "../local/world-entry.js";
import { expireKeptWorlds, sweepDeletedMedia } from "../src/cloudflare-entry.js";
import { openTown, packBirth, start, TOWN } from "./kept-world-fixture.js";
import { connectionString, holdCluster, testWorld, truthOf, withClient } from "./world-fixture.js";
import { NATIVE_ARTIFACT_KEYRING } from "./world-owner/native-harness.js";

it("rotates an entire failed page and acknowledges only confirmed bucket removals", async () => {
  const db = await holdCluster((opened) => openTown(opened, 3));
  onTestFinished(() => db.close());
  const sql = truthOf(db.fixture);
  const pack = packBirth(
    await testWorld("../packages/simulator/test/fixtures/neutral/fixture/reference"),
  );
  const born = (id: string) => withClient(db.fixture.environment, (c) => start(c, pack, id));
  const idle = await born("idle");
  const live = await born("live");
  const last = await born("last");
  const directory = await mkdtemp(join(tmpdir(), "artifact-retries-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  onTestFinished(() => {
    log.mockRestore();
  });

  const bytes = (n: number) => Buffer.from(`private recording ${n}`);
  const hashes = await Promise.all(
    Array.from({ length: 103 }, async (_, n) => {
      const hash = createHash("sha256").update(bytes(n)).digest("hex");
      await writeFile(join(directory, hash), bytes(n));
      return hash;
    }),
  );
  const prefix = `durable/${Buffer.from(TOWN).toString("hex")}/sha256/`;
  await sql(`INSERT INTO clockgrove.artifact_references
    (tenant_id,world_id,timeline_id,partition_id,space_id,artifact_id,content_hash,media_type,
     storage_key,byte_length,privacy_class,retention_class,encryption,erased_at)
    SELECT s.tenant_id,s.world_id,s.timeline_id,s.partition_id,s.space_id,'file-'||n,
      'sha256:'||hash,'image/png','${prefix}'||hash,size,'public_scene','durable','none',
      CASE WHEN n>=2 THEN now()-interval '1 day'+n*interval '1 second' END
    FROM (VALUES ${hashes.map((hash, n) => `(${n},'${hash}',${bytes(n).length})`).join(",")}) AS files(n,hash,size)
    CROSS JOIN LATERAL (SELECT * FROM clockgrove.timeline_partitions
      WHERE tenant_id='${TOWN}' AND world_id=CASE WHEN n<2 THEN '${idle.worldId}' ELSE '${live.worldId}' END
      LIMIT 1) s;
    UPDATE clockgrove_birth.kept_worlds SET played_at=now()-interval '2 years' WHERE world_id='${idle.worldId}'`);

  let outage = true;
  const attempts: string[] = [];
  let heldTogether = "";
  const env = {
    HYPERDRIVE: { connectionString: connectionString(db.fixture.environment) },
    ARTIFACTS_BUCKET: {
      async delete(key: string) {
        const hash = basename(key);
        attempts.push(hash);
        const first = attempts.length === 1;
        if (first) {
          // Inspect the first bucket call while its transaction is still open.
          heldTogether = await sql(`SELECT max(keys) FROM (
            SELECT count(*) AS keys FROM pg_locks WHERE locktype='advisory' AND granted
              AND mode='ExclusiveLock' AND objsubid=1 AND (classid::bigint << 32 | objid::bigint)
                IN (SELECT hashtextextended('stored-object/' || storage_key,2164)
                    FROM clockgrove_birth.expired_objects)
              GROUP BY pid) locks`);
        }
        if (outage && (first || hashes.slice(2, 102).includes(hash)))
          throw new Error(`could not delete ${key}`);
        await rm(join(directory, hash));
      },
    },
  } as unknown as Parameters<typeof expireKeptWorlds>[0];

  expect(await expireKeptWorlds(env)).toEqual({ worlds: 1, objects: 1 });
  expect(attempts).toHaveLength(2);
  expect(heldTogether).toBe("1");
  expect(await sql("SELECT storage_key FROM clockgrove_birth.expired_objects")).toBe(
    prefix + attempts[0],
  );
  expect(await readFile(join(directory, attempts[0]!))).toEqual(
    bytes(hashes.indexOf(attempts[0]!)),
  );
  expect(await sweepDeletedMedia(env)).toEqual({ objects: 0 });
  expect(await sweepDeletedMedia(env)).toEqual({ objects: 1 });
  expect(await readdir(directory)).toHaveLength(101);
  expect(
    await sql(
      "SELECT count(*) FROM clockgrove.artifact_references WHERE erased_at IS NOT NULL AND storage_key IS NOT NULL",
    ),
  ).toBe("100");
  expect(log.mock.calls).toEqual([
    [JSON.stringify({ event: "artifact-deletion-failed", source: "expired-world", failed: 1 })],
    [JSON.stringify({ event: "artifact-deletion-failed", source: "forgotten-media", failed: 100 })],
    [JSON.stringify({ event: "artifact-deletion-failed", source: "forgotten-media", failed: 99 })],
  ]);

  outage = false;
  expect(await expireKeptWorlds(env)).toEqual({ worlds: 0, objects: 1 });
  expect(await sweepDeletedMedia(env)).toEqual({ objects: 100 });
  expect(await readdir(directory)).toEqual([]);
  expect(await expireKeptWorlds(env)).toEqual({ worlds: 0, objects: 0 });
  expect(await sweepDeletedMedia(env)).toEqual({ objects: 0 });
  expect(log).toHaveBeenCalledTimes(3);

  // The local host's own schedule does both, though it takes no files.
  await writeFile(join(directory, hashes[2]!), bytes(2));
  await sql(`UPDATE clockgrove.artifact_references SET storage_key='${prefix}${hashes[2]}'
      WHERE artifact_id='file-2';
    UPDATE clockgrove_birth.kept_worlds SET played_at=now()-interval '2 years' WHERE world_id='${last.worldId}'`);
  await localHost.scheduled(undefined, {
    ...env,
    ARTIFACT_KEYRING: NATIVE_ARTIFACT_KEYRING,
    MCP_CREDENTIAL_KEY: Buffer.alloc(32).toString("base64url"),
  } as unknown as Parameters<typeof localHost.scheduled>[1]);
  expect(await readdir(directory)).toEqual([]);
  expect(await sql(`SELECT count(*) FROM clockgrove.worlds WHERE world_id='${last.worldId}'`)).toBe(
    "0",
  );
});
