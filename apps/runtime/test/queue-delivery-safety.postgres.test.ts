// test-tier: 1
// test-seconds: 2.5
// test-claim: One missed and one duplicate Queue delivery leave each logical effect in PostgreSQL
//   exactly once
// test-reason: Measured 9.4 s locally, over or within reach of tier 0's 15 s on CI's slower
//   runners, so it runs after each merge to main.

import { describe, expect, it } from "vitest";
import { queueDeliveries, runtimeState } from "./queue-delivery.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  untilFact,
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
        // until scheduled reconciliation publishes it. Beside it, a duplicate delivery: the consumed
        // message is replayed through its source Queue. The cloud suite runs the same scenarios.
        const failed = () => owner.logs().filter((log) => log.includes("sweep_failed"));
        const events = () =>
          sql(
            "SELECT md5(jsonb_agg(to_jsonb(e) ORDER BY event_id)::text) FROM clockgrove.events e",
          );
        let consumed = { at: "", events: "" };
        const deliveries = queueDeliveries(
          {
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
          },
          {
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
          },
        );
        await Promise.all([deliveries.missed, deliveries.duplicate]);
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

        // Each commit publishes its own message: while another pass of the world holds a claim, the
        // next commit's message is still consumed.
        await sql(
          "CREATE FUNCTION clockgrove.queue_held() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.dispatch_id='queue-held:dispatch:world-reactions' AND NEW.status='leased' THEN PERFORM pg_advisory_xact_lock(1320); END IF; RETURN NEW; END $$; CREATE TRIGGER queue_held BEFORE UPDATE ON clockgrove.event_dispatches FOR EACH ROW EXECUTE FUNCTION clockgrove.queue_held()",
        );
        const time = (await runtimeState(owner)).clock.value.simulationTime;
        await owner.withSqlClient(async (client) => {
          await client.query("SELECT pg_advisory_lock(1320)");
          const submit = (id: string, through: bigint) =>
            owner.submit(advanceCommand(world, id, through, null));
          expect((await submit("queue-held", time + 60_000n)).status).toBe(200);
          await waitForOwnerSql(
            sql,
            "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND objid=1320 AND NOT granted",
            "1",
          );
          expect((await submit("queue-next", time + 120_000n)).status).toBe(200);
          await waitForOwnerSql(
            sql,
            "SELECT (consumed_at IS NOT NULL)::text FROM clockgrove.event_dispatches WHERE dispatch_id='queue-next:dispatch:world-reactions'",
            "true",
          );
          expect(await dispatch("queue-held", "status || '|' || (consumed_at IS NULL)")).toBe(
            "pending|true",
          );
          await client.query("SELECT pg_advisory_unlock(1320)");
        });
        await waitForOwnerSql(
          sql,
          "SELECT (consumed_at IS NOT NULL)::text FROM clockgrove.event_dispatches WHERE dispatch_id='queue-held:dispatch:world-reactions'",
          "true",
        );
        await sql(
          "DROP TRIGGER queue_held ON clockgrove.event_dispatches; DROP FUNCTION clockgrove.queue_held()",
        );
      });
    },
    110_000,
  );
});
