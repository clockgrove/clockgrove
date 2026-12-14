import { describe, expect, it } from "vitest";
import { duplicateQueueDelivery, missedQueueDelivery } from "./queue-delivery.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  untilFact,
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
        // until scheduled reconciliation publishes it. The cloud suite runs the same scenario.
        const failed = () => owner.logs().filter((log) => log.includes("sweep_failed"));
        await missedQueueDelivery({
          request: (path, body) => owner.request(path, body),
          scope: owner.scope,
          advance: (id, through) => advanceCommand(world, id, through, null),
          commandId: "queue-missed",
          deadlineMs: 120_000,
          sql,
          refused: async () => {
            await untilFact(() => failed().length > 0, 60_000);
            expect(failed()).toHaveLength(1);
          },
          // The cron itself: the cloud suite runs its sweep through the operator's
          // reconcile-publication instead.
          reconcile: async () => {
            await owner.reconcileDispatches();
          },
        });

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
          session: (operation) =>
            owner.withSqlClient((client) =>
              operation(async (text) => {
                const row = (await client.query(text)).rows[0] as
                  | Record<string, unknown>
                  | undefined;
                return row === undefined ? "" : String(Object.values(row)[0]);
              }),
            ),
          sql,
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
