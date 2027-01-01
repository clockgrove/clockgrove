// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A world charges checks alongside pictures, scopes appeals and retries abandoned and retired files until storage confirms deletion.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { installAuthorization, type PostgreSqlClient } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { sweepPlayerMedia } from "../src/expired-media.js";
import { playerMediaStore } from "../src/player-media-store.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { startPrivateWorld } from "./private-world-fixture.js";
import { withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("keeps clean files only with their records and retries unconfirmed removals", async () => {
  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    const connect = <T>(run: (client: PostgreSqlClient) => Promise<T>) =>
      withClient(owner.fixture.environment, run);
    const { scope } = await startPrivateWorld(owner);
    const store = playerMediaStore(connect, scope, 100);
    const begin = async () => {
      const id = await store.begin("principal-outsider", "photo", "invited", 20);
      if (!id) throw new Error("check refused");
      return id;
    };
    const lost = await begin();
    const orphan = await begin();
    const refused = await begin();
    const kept = await begin();
    const retired = await begin();
    expect(
      await worldMediaStore(
        connect,
        owner.scope,
        100,
      )(
        {
          holder: "bob",
          medium: "picture",
          moment: "dawn",
          automatic: false,
          limitMicrousd: 1,
          allowed: async () => true,
        },
        async () => {
          throw new Error("unexpected dispatch");
        },
      ),
    ).toEqual({ status: "spent" });
    expect(
      await store.finish(refused, "principal-outsider", 4, {
        result: "refused",
        reason: "violence",
        appealable: true,
      }),
    ).toBe(true);
    expect(await store.appeal(refused, "bob", true)).toBeNull();
    expect(await store.appeal(refused, "principal-outsider", true)).toBe("open");
    expect(await store.decide(refused, "upheld")).toBe(true);
    expect(await store.appeal(refused, "principal-outsider", true)).toBe("upheld");
    expect(await store.appeal(refused, "principal-outsider", false)).toBe("upheld");
    expect(await store.appeal(refused, "bob", false)).toBeNull();
    expect(
      await playerMediaStore(connect, owner.scope, 100).appeal(
        refused,
        "principal-outsider",
        false,
      ),
    ).toBeNull();
    const root = await mkdtemp(join(tmpdir(), "checked-"));
    const directory = join(root, "player-media");
    const sweep = () =>
      sweepPlayerMedia(connect, { delete: (key) => rm(join(root, key), { force: true }) });
    try {
      await mkdir(directory);
      const accept = async (job: string) => {
        const written = await store.write(job, "principal-outsider", (key) =>
          writeFile(join(root, key), "clean"),
        );
        if (!written) return false;
        return store.finish(job, "principal-outsider", 5, {
          result: "file",
          async record(client) {
            if (job === orphan) throw new Error("lost before attachment");
            await installAuthorization(client, {
              tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
              principalId: decodeOpaqueId("principal-outsider", "PrincipalId"),
              privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
            });
            await client.query(
              `INSERT INTO clockgrove.media_items
            (tenant_id,world_id,item_id,principal_id,kind,words,state)
            VALUES ($1,$2,$3,'principal-outsider','photo','a garden','kept')`,
              [scope.tenantId, scope.worldId, job],
            );
          },
        });
      };
      await expect(accept(orphan)).rejects.toThrow("lost before attachment");
      expect(await accept(kept)).toBe(true);
      expect(await accept(kept)).toBe(false);
      expect(await accept(retired)).toBe(true);
      expect(await store.report()).toMatchObject({
        counts: { held: 5, passed: 2, violence: 1 },
        chargedMicrousd: 54,
        appeals: [
          {
            id: refused,
            sender: "principal-outsider",
            category: "violence",
            mode: "invited",
            status: "upheld",
          },
        ],
        removals: [],
      });
      const items = await owner.sql(
        `SELECT coalesce(json_agg(item_id ORDER BY item_id),'[]') FROM clockgrove.media_items
           WHERE world_id='${scope.worldId}'`,
      );
      expect(JSON.parse(items)).toEqual([kept, retired].sort());
      expect(
        await owner.sql(
          `SELECT principal_id || '/' || words FROM clockgrove.media_items WHERE item_id='${kept}'`,
        ),
      ).toBe("principal-outsider/a garden");
      const stopped = await begin();
      expect(
        await store.finish(stopped, "principal-outsider", 0, {
          result: "refused",
          reason: "budget",
          appealable: true,
        }),
      ).toBe(true);
      expect(await store.appeal(stopped, "principal-outsider", true)).toBeNull();
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.player_media_checks WHERE job='${stopped}'`,
        ),
      ).toBe("0");
      await sweep();
      expect((await readdir(directory)).sort()).toEqual([kept, orphan, retired].sort());
      await owner.sql(
        "UPDATE clockgrove.player_media_checks SET expires_at=now() WHERE state='pending'",
      );
      expect(await accept(lost)).toBe(false);
      // A directory in place of the lost job's file makes the real unlink fail.
      await mkdir(join(directory, lost));
      await sweep();
      expect((await store.report()).removals).toMatchObject([{ job: lost, attempts: 1 }]);
      expect((await readdir(directory)).sort()).toEqual([kept, lost, retired].sort());
      await rm(join(directory, lost), { recursive: true });
      await writeFile(join(directory, lost), "late");
      await sweep();
      expect(await readFile(join(directory, lost), "utf8")).toBe("late");
      await owner.sql("UPDATE clockgrove.player_media_removals SET next_at=now()");
      expect(await store.drop(kept, "bob")).toBe(false);
      expect(await store.drop(kept, "principal-outsider")).toBe(true);
      await sweep();
      expect((await store.report()).removals).toEqual([]);
      expect(await readdir(directory)).toEqual([retired]);
      await owner.sql(`BEGIN;
        SET LOCAL ROLE clockgrove_migrator;
        UPDATE clockgrove_birth.kept_worlds SET expiring=true
          WHERE tenant_id='${scope.tenantId}' AND world_id='${scope.worldId}';
        SELECT clockgrove.delete_kept_worlds('${scope.tenantId}',ARRAY['${scope.worldId}']);
        COMMIT`);
      await sweep();
      expect(await readdir(directory)).toEqual([]);
      expect(await owner.sql("SELECT count(*) FROM clockgrove.player_media_checks")).toBe("0");
      expect(
        await owner.sql(
          "SELECT charged_microusd FROM clockgrove.rerun_budgets WHERE purpose='media'",
        ),
      ).toBe("54");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
