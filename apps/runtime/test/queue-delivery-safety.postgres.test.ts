import { describe, expect, it } from "vitest";
import { duplicateQueueDelivery } from "./queue-delivery.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

describe("Queue delivery safety", () => {
  it.skipIf(isNativeWorldOwnerChild())(
    "owns Queue delivery and PostgreSQL resources",
    async () => {
      await runNativeWorldOwnerProcess(
        "apps/runtime/test/queue-delivery-safety.postgres.test.ts",
        "fixture",
        { queues: true },
      );
    },
    210_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "one missed and one duplicate Queue delivery leave each logical effect exactly once",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const { sql, world } = owner;
        const dispatch = (key: string, expression: string) =>
          sql(
            `SELECT ${expression} FROM clockgrove.event_dispatches WHERE dispatch_id='${key}:dispatch:world-reactions'`,
          );
        for (const grant of ["runtime:world-inspect", "runtime:world-operate"])
          await sql(
            `UPDATE clockgrove.world_memberships SET grants = array_append(grants, '${grant}')`,
          );

        // A missed delivery: the post-commit claim fails, so the Queue never receives the message
        // until scheduled reconciliation publishes it.
        await sql(
          "CREATE FUNCTION clockgrove.queue_missed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.dispatch_id='queue-missed:dispatch:world-reactions' AND NEW.status='leased' THEN RAISE EXCEPTION USING ERRCODE='40001'; END IF; RETURN NEW; END $$; CREATE TRIGGER queue_missed BEFORE UPDATE ON clockgrove.event_dispatches FOR EACH ROW EXECUTE FUNCTION clockgrove.queue_missed()",
        );
        expect(
          (await owner.submit(advanceCommand(world, "queue-missed", 120_000n, null))).status,
        ).toBe(200);
        const failed = () => owner.logs().filter((log) => log.includes("sweep_failed"));
        for (let attempt = 0; attempt < 300 && failed().length === 0; attempt++)
          await sql("SELECT pg_sleep(0.01)");
        expect(failed()).toHaveLength(1);
        expect(
          await dispatch(
            "queue-missed",
            "status || '|' || attempts || '|' || (consumed_at IS NULL)",
          ),
        ).toBe("pending|0|true");
        await sql(
          "DROP TRIGGER queue_missed ON clockgrove.event_dispatches; DROP FUNCTION clockgrove.queue_missed()",
        );
        await owner.reconcileDispatches();
        await waitForOwnerSql(
          sql,
          "SELECT count(*) FROM clockgrove.event_dispatches WHERE dispatch_id='queue-missed:dispatch:world-reactions' AND consumed_at IS NOT NULL",
          "1",
          500,
        );

        // A duplicate delivery: the consumed message is replayed through its source Queue.
        const events = () =>
          sql(
            "SELECT md5(jsonb_agg(to_jsonb(e) ORDER BY event_id)::text) FROM clockgrove.events e",
          );
        let consumed = { at: "", events: "" };
        await duplicateQueueDelivery({
          request: (path, body) => owner.request(path, body),
          scope: owner.scope,
          advance: (id, through) => advanceCommand(world, id, through, null),
          commandId: "queue-duplicate",
          deadlineMs: 30_000,
          consumed: async () => {
            consumed = {
              at: await dispatch("queue-duplicate", "consumed_at::text"),
              events: await events(),
            };
          },
          settle: async () => {
            await sql("SELECT pg_sleep(2)");
          },
        });
        expect(await dispatch("queue-duplicate", "consumed_at::text")).toBe(consumed.at);
        expect(await events()).toBe(consumed.events);

        // Each command's effects, counted in the canonical database: one committed receipt, its
        // events, one world-reactions message, consumed once.
        expect(
          await sql(
            "SELECT string_agg(concat_ws('|', r.command_id, r.status, (SELECT count(*) FROM clockgrove.events e WHERE e.command_id = r.command_id) = cardinality(r.canonical_event_ids) AND cardinality(r.canonical_event_ids) > 0, (SELECT count(*) FROM clockgrove.event_dispatches d WHERE d.dispatch_id = r.command_id || ':dispatch:world-reactions'), (SELECT count(*) FROM clockgrove.event_dispatches d WHERE d.dispatch_id = r.command_id || ':dispatch:world-reactions' AND d.consumed_at IS NOT NULL)), ',' ORDER BY r.command_id) FROM clockgrove.command_receipts r WHERE r.command_id IN ('queue-missed','queue-duplicate')",
          ),
        ).toBe("queue-duplicate|committed|t|1|1,queue-missed|committed|t|1|1");
        expect(
          await sql(
            "SELECT count(*) FROM clockgrove.event_dispatches WHERE channel='world-reactions' AND consumed_at IS NOT NULL",
          ),
        ).toBe("2");
      });
    },
    110_000,
  );
});
