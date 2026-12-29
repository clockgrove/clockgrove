// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 15
// test-claim: A public pair creation uses one shared live cut and rolls back both ordinary forks,
//   retaining retry and capacity outcomes.
import type { PreviewPairHandles } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/preview-pair-creation.journey.postgres.test.ts";
it("publishes only complete sibling pairs and journals one refusal when only one branch slot remains", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+pond-stock", {
      inheritOutput: "bounded",
    });
  await withNativeWorldOwner(
    async (owner) => {
      await enablePreviewInspection(owner);
      const create = (pairId: string) =>
        owner.request("/v1/runtime/previews/fork-pair", { version: 1, ...owner.scope, pairId });
      const count = () =>
        owner.sql("SELECT count(*) FROM clockgrove.timelines WHERE kind='branch'");
      await owner.sql(`CREATE FUNCTION clockgrove.interrupt_pair_control() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.fork_request_id LIKE 'preview-pair/%/control' THEN RAISE EXCEPTION 'interrupted control fork'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER test_control BEFORE INSERT ON clockgrove.fork_manifests FOR EACH ROW EXECUTE FUNCTION clockgrove.interrupt_pair_control()`);
      expect((await create("pair-1")).status).toBe(500);
      expect(await count()).toBe("0");
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'trusted:fork:preview-pair/%'",
        ),
      ).toBe("0");
      await owner.sql("DROP TRIGGER test_control ON clockgrove.fork_manifests");
      const [first, retry] = await Promise.all([create("pair-1"), create("pair-1")]);
      expect(first, JSON.stringify(first)).toMatchObject({ status: 200 });
      expect(retry).toEqual(first);
      await owner.sql(`CREATE OR REPLACE FUNCTION clockgrove.interrupt_pair_control() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.fork_request_id LIKE 'preview-pair/%/control' THEN PERFORM pg_advisory_xact_lock(533,1); END IF; RETURN NEW; END $$;
        CREATE TRIGGER test_control BEFORE INSERT ON clockgrove.fork_manifests FOR EACH ROW EXECUTE FUNCTION clockgrove.interrupt_pair_control()`);
      await owner.withSqlClient(async (db) => {
        const liveTime = await owner.sql(
          `SELECT simulation_time FROM clockgrove.partition_states WHERE timeline_id='${owner.scope.timelineId}' AND space_id='${owner.scope.spaceId}'`,
        );
        await db.query("BEGIN");
        await db.query("SELECT pg_advisory_xact_lock(533,1)");
        const pending = create("pair-2");
        try {
          await expect
            .poll(
              async () =>
                (
                  await db.query(
                    "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=533 AND objid=1 AND NOT granted",
                  )
                ).rows.length,
              { timeout: 30_000 },
            )
            .toBe(1);
          expect(await count()).toBe("2"); // The first new sibling is still uncommitted.
          expect(
            (
              await owner.submit(
                advanceCommand(owner.world, "live-during-pair", BigInt(liveTime) + 1000n, null, {
                  maxInputs: 1024,
                  maxEvents: 4096,
                }),
              )
            ).status,
          ).toBe(200);
        } finally {
          await db.query("ROLLBACK");
        }
        const published = await pending;
        expect(published, JSON.stringify(published)).toMatchObject({ status: 200 });
        const handles = published.body as PreviewPairHandles;
        const cuts = await db.query(
          "SELECT manifest->>'forkSimulationTime' AS time FROM clockgrove.fork_manifests WHERE branch_timeline_id=ANY($1::text[])",
          [[handles.controlTimelineId, handles.previewTimelineId]],
        );
        expect(cuts.rows).toEqual([{ time: liveTime }, { time: liveTime }]);
        expect(await create("pair-2")).toEqual(published);
      });
      await owner.sql("DROP TRIGGER test_control ON clockgrove.fork_manifests");
      expect((await create("pair-3")).status).toBe(200);
      await forkFixtureWorld(owner, "legacy-seventh");
      expect(await count()).toBe("7");
      const full = await create("pair-4");
      expect(full).toEqual({ status: 409, body: { error: "branch_limit" } });
      expect(await count()).toBe("7");
      expect(await create("pair-1")).toEqual(first);
      expect(await create("pair-4")).toEqual(full);
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'trusted:fork:preview-pair/%' AND status='rejected'",
        ),
      ).toBe("2");
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-author') WHERE principal_id='principal-runtime'",
      );
      expect(await create("pair-1")).toEqual({
        status: 403,
        body: { error: "authorization_refused" },
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
