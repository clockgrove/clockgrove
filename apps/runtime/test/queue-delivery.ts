// A missed and a duplicate Queue delivery, run against a hosted environment by the cloud suite and
// against a local world by ./queue-delivery-safety.postgres.test.ts.
//
// The duplicate is delivered through the runtime's HTTP surface: the owner advances the world, waits
// until its world-reactions message is consumed, then replays that message through its source
// Queue. The wait for the duplicate ends on facts: the owner holds the message's dispatch row locked
// until the consumer is seen waiting for it, then waits for the consumer's transaction to end. While
// the row is held no delivery can consume the message, so the owner's view and the records the
// duplicate is compared with are read then, beside the replay. The duplicate's consumption must
// append no event to the journal, and in the canonical database, as its owner, change neither the
// message's consumption nor the command's events: its effects are counted there. The journal head
// itself is no measure: the world's clock runs, so its alarms commit their own steps meanwhile.
//
// For the missed delivery, a trigger refuses the message's post-commit claim, so the Queue never
// receives it, until the fault is removed (or lapses) and the scheduled reconciliation publishes
// it: locally the cron itself, in the cloud suite the operator's `reconcile-publication`, which runs
// the cron's sweep for the world at once. Each command's effects are counted the same way: one committed receipt with its events, one
// world-reactions message, consumed once.
//
// The two run at once (`queueDeliveries`), ordered by facts only where they meet:
// - The fault refuses any claim page holding its message, so another message in that page waits
//   for the cron. The missed delivery starts once the duplicate's message is published: no claim
//   can take it again. Its clock is read then, so its command advances the world past the
//   duplicate's (the same target would commit no event).
// - DROP TRIGGER takes an ACCESS EXCLUSIVE lock on clockgrove.event_dispatches. Behind the
//   duplicate's row lock it would queue every later access to the table, the reads and the
//   consumer the duplicate waits for among them. The duplicate locks its row once the fault is
//   removed; what the missed delivery does after that only reads, or claims, leases and consumes
//   its own rows, so it never waits on the duplicate's transaction. That transaction needs a
//   session of its own: the missed delivery's statements must not run inside it.
// Each gate also opens once the scenario that would open it has ended, so one scenario's failure
// is reported as its own and never holds up the other.
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import type { CommandEnvelope } from "@clockgrove/contracts";
import { expect } from "vitest";
import type { RuntimeStateView } from "../src/inspector.js";

export interface QueueDeliveryTarget {
  /** POSTs `body` as JSON to `path` as the world's owner. */
  request(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
  readonly scope: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly timelineId: string;
    readonly spaceId: string;
  };
  advance(commandId: string, targetTime: bigint): CommandEnvelope<string, unknown>;
  readonly commandId: string;
  /** How long the message may take to be consumed. */
  readonly deadlineMs: number;
  /** Called once the message is consumed, before the duplicate. */
  consumed?(): Promise<void>;
  /**
   * Runs `operation` on one database session as the canonical database's owner (its `sql` is
   * `sql` below, bound to that one connection), so a transaction spans its calls.
   */
  session<T>(operation: (sql: (text: string) => Promise<string>) => Promise<T>): Promise<T>;
  /** Runs SQL as the canonical database's owner; the first column of the last row, as text. */
  sql(text: string): Promise<string>;
}

export async function runtimeState(
  target: Pick<QueueDeliveryTarget, "request" | "scope">,
): Promise<RuntimeStateView> {
  const response = await target.request("/v1/runtime/runtime-state", {
    schemaVersion: 1,
    ...target.scope,
  });
  // A refusal or failure names its code in the body; the assertion shows it.
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  if (!Array.isArray(response.body)) throw new Error("expected a canonical-node response");
  return decodeCanonicalNode(response.body) as RuntimeStateView;
}

async function submitAdvance(
  target: Pick<QueueDeliveryTarget, "request" | "scope" | "advance" | "commandId">,
  simulationTime: bigint,
): Promise<void> {
  const submitted = await target.request("/v1/runtime/commands", {
    schemaVersion: 1,
    ...target.scope,
    routingEpoch: "1",
    authorityEpoch: "1",
    command: encodeCanonicalNode(target.advance(target.commandId, simulationTime + 60_000n)),
  });
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
}

// Each fact is one query of the canonical database, so it is polled every 100 ms.
async function until(fact: () => Promise<boolean>, deadlineMs: number, what: string, pollMs = 100) {
  const deadline = Date.now() + deadlineMs;
  while (!(await fact())) {
    if (Date.now() > deadline) throw new Error(`${what} within ${deadlineMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export interface MissedDeliveryTarget
  extends Pick<
    QueueDeliveryTarget,
    "request" | "scope" | "advance" | "commandId" | "deadlineMs" | "sql"
  > {
  /** Called once the claim was refused, before the fault is removed. */
  refused?(): Promise<void>;
  /** Runs the scheduled reconciliation once the fault is removed. */
  reconcile(messageId: string): Promise<void>;
}

/** The missed and the duplicate delivery at once; each promise settles with its own scenario. */
export function queueDeliveries(missed: MissedDeliveryTarget, duplicate: QueueDeliveryTarget) {
  const gate = () => {
    let resolve = () => {};
    const opened = new Promise<void>((opens) => {
      resolve = opens;
    });
    return { open: () => resolve(), opened };
  };
  const published = gate();
  const removed = gate();
  const duplicateDelivery = duplicateQueueDelivery(duplicate, published.open, removed.opened);
  const missedDelivery = missedQueueDelivery(missed, published.opened, removed.open);
  duplicateDelivery.then(published.open, published.open);
  missedDelivery.then(removed.open, removed.open);
  return { missed: missedDelivery, duplicate: duplicateDelivery };
}

async function missedQueueDelivery(
  target: MissedDeliveryTarget,
  published: Promise<void>,
  removed: () => void,
): Promise<void> {
  await published;
  const { sql, commandId } = target;
  const messageId = `${commandId}:dispatch:world-reactions`;
  if (!/^[a-z0-9-]+$/.test(commandId)) throw new Error("a missed delivery's command id is a slug");
  const trigger = `queue_missed_${commandId.replaceAll("-", "_")}`;
  const fault = `clockgrove.${trigger}`;
  const dispatch = (expression: string) =>
    sql(`SELECT ${expression} FROM clockgrove.event_dispatches WHERE dispatch_id='${messageId}'`);
  // nextval survives the refused claim's rollback, so the sequence shows the refusal happened. The
  // fault runs as its creator, whichever role makes the claim. It is bounded on the database's own
  // clock: should this runner die before its cleanup, the fault lapses by itself and the next
  // reconciliation recovers the message, whatever became of the finally block below.
  const faultMs = 2 * target.deadlineMs;
  // The clock is read while the fault is made; a failed read still removes the fault below.
  const clock = runtimeState(target);
  clock.catch(() => {});
  await sql(
    `CREATE SEQUENCE ${fault}; DO $do$ BEGIN EXECUTE format($f$CREATE FUNCTION ${fault}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$ BEGIN IF NEW.dispatch_id='${messageId}' AND NEW.status='leased' AND clock_timestamp() < %L::timestamptz THEN PERFORM nextval('${fault}'); RAISE EXCEPTION USING ERRCODE='40001'; END IF; RETURN NEW; END $$$f$, clock_timestamp() + ${faultMs} * interval '1 millisecond'); END $do$; CREATE TRIGGER ${trigger} BEFORE UPDATE ON clockgrove.event_dispatches FOR EACH ROW EXECUTE FUNCTION ${fault}()`,
  );
  try {
    await submitAdvance(target, (await clock).clock.value.simulationTime);
    await until(
      async () => (await sql(`SELECT is_called::text FROM ${fault}`)) === "true",
      target.deadlineMs,
      `${messageId} was not claimed`,
    );
    expect(await dispatch("status || '|' || attempts || '|' || (consumed_at IS NULL)")).toBe(
      "pending|0|true",
    );
    await target.refused?.();
  } finally {
    try {
      await sql(
        `DROP TRIGGER IF EXISTS ${trigger} ON clockgrove.event_dispatches; DROP FUNCTION IF EXISTS ${fault}(); DROP SEQUENCE IF EXISTS ${fault}`,
      );
    } finally {
      removed();
    }
  }
  await target.reconcile(messageId);
  await until(
    async () => (await dispatch("count(*) FILTER (WHERE consumed_at IS NOT NULL)")) === "1",
    target.deadlineMs,
    `${messageId} was not reconciled and consumed`,
  );
  expect(await commandEffects(sql, commandId)).toBe("committed|t|1|1");
}

/**
 * One command's effects, counted in the canonical database: its receipt's status, whether its
 * events are all there and there are some, how many world-reactions messages it has and how many
 * of them are consumed.
 */
export function commandEffects(sql: (text: string) => Promise<string>, commandId: string) {
  return sql(
    `SELECT concat_ws('|', r.status, (SELECT count(*) FROM clockgrove.events e WHERE e.command_id = r.command_id) = cardinality(r.canonical_event_ids) AND cardinality(r.canonical_event_ids) > 0, (SELECT count(*) FROM clockgrove.event_dispatches d WHERE d.dispatch_id = r.command_id || ':dispatch:world-reactions'), (SELECT count(*) FROM clockgrove.event_dispatches d WHERE d.dispatch_id = r.command_id || ':dispatch:world-reactions' AND d.consumed_at IS NOT NULL)) FROM clockgrove.command_receipts r WHERE r.command_id = '${commandId}'`,
  );
}

/**
 * The operator's `reconcile-publication` of a world-reactions message: the runtime runs the cron's
 * world-reactions sweep for the message's world now. It needs `runtime:world-operate`.
 */
export async function reconcilePublication(
  target: Pick<QueueDeliveryTarget, "request" | "scope">,
  messageId: string,
): Promise<void> {
  const action = "reconcile-publication";
  expect(
    await target.request("/v1/runtime/actions", {
      schemaVersion: 1,
      ...target.scope,
      action,
      messageId,
    }),
  ).toEqual({ status: 200, body: { action, messageId, outcome: "reconciled" } });
}

async function duplicateQueueDelivery(
  target: QueueDeliveryTarget,
  published: () => void,
  faultRemoved: Promise<void>,
): Promise<{ messageId: string; journalHead: bigint }> {
  const messageId = `${target.commandId}:dispatch:world-reactions`;
  const state = async () => {
    const view = await runtimeState(target);
    const backlog = view.worldReactions.value;
    if (backlog.redacted || backlog.unconsumed === null)
      throw new Error("the world-reactions backlog is redacted from the owner");
    const total = Object.values(backlog.unconsumed).reduce((sum, count) => sum + count, 0);
    // Only a complete page shows that a message absent from it is consumed.
    const consumed =
      total === backlog.oldest.length && backlog.oldest.every((row) => row.messageId !== messageId);
    return { view, consumed, total };
  };

  const before = await state();
  await submitAdvance(target, before.view.clock.value.simulationTime);
  if (!/^[a-z0-9-]+$/.test(target.commandId))
    throw new Error("a duplicate delivery's command id is a slug");
  // The original delivery's consumption, as the canonical database records it. The row is locked
  // below only after it, so the lock never holds up the original delivery. A delivered or consumed
  // message is never claimed again: from then on the missed delivery's fault cannot hold it.
  await until(
    async () => {
      const fact = await target.sql(
        `SELECT CASE WHEN consumed_at IS NOT NULL THEN 'consumed' ELSE status END FROM clockgrove.event_dispatches WHERE dispatch_id='${messageId}'`,
      );
      if (fact === "delivered" || fact === "consumed") published();
      return fact === "consumed";
    },
    target.deadlineMs,
    `${messageId} was not consumed`,
  );
  // The consumed message and the command's events, as the canonical database holds them.
  const records = async () =>
    target.sql(
      `SELECT concat_ws('|', (SELECT consumed_at::text FROM clockgrove.event_dispatches WHERE dispatch_id='${messageId}'), (SELECT md5(coalesce(jsonb_agg(to_jsonb(e) ORDER BY event_id)::text, '')) FROM clockgrove.events e WHERE e.command_id='${target.commandId}'))`,
    );
  // The owner's view and the records before the duplicate, read while it is sent: the row lock
  // keeps any delivery from consuming the message until they are read.
  const committedRecords = async () => {
    const deadline = Date.now() + target.deadlineMs;
    let committed = await state();
    while (!committed.consumed) {
      if (Date.now() > deadline)
        throw new Error(
          `${messageId} was not seen consumed within ${target.deadlineMs} ms (${committed.total} unconsumed in the scope)`,
        );
      await new Promise((resolve) => setTimeout(resolve, 250));
      committed = await state();
    }
    const original = await records();
    await target.consumed?.();
    return { journalHead: committed.view.placement.value.journalHead, original };
  };

  await faultRemoved;
  const row = `SELECT 1 FROM clockgrove.event_dispatches WHERE dispatch_id='${messageId}' FOR UPDATE`;
  // A row lock writes its holder's transaction ID to the row's xmax; an update, to its new xmin.
  const locker = `SELECT (CASE WHEN xmax = '0'::xid THEN xmin ELSE xmax END)::text FROM clockgrove.event_dispatches WHERE dispatch_id='${messageId}'`;
  const { journalHead, original, since, duplicate } = await target.session(async (sql) => {
    // The consumer reads the dispatch row FOR UPDATE, so while this transaction holds it the
    // duplicate's consumption waits on this transaction's ID, where pg_locks shows it.
    await sql("BEGIN");
    let held = "";
    let since = "";
    const read = await (async () => {
      try {
        await sql(row);
        held = await sql(locker);
        since = await sql("SELECT pg_current_xact_id()::text");
        const [committed, replayed] = await Promise.all([
          committedRecords(),
          target.request("/v1/runtime/actions", {
            schemaVersion: 1,
            ...target.scope,
            action: "replay-message",
            messageId,
          }),
        ]);
        expect(replayed).toEqual({
          status: 200,
          body: { action: "replay-message", messageId, outcome: "replayed" },
        });
        await until(
          async () =>
            (await sql(
              `SELECT count(*) FROM pg_locks AS waiter JOIN pg_locks AS holder ON holder.pid = pg_backend_pid() AND holder.locktype = 'transactionid' AND holder.granted WHERE waiter.locktype = 'transactionid' AND NOT waiter.granted AND waiter.transactionid = holder.transactionid`,
            )) !== "0",
          target.deadlineMs,
          `${messageId}'s duplicate was not delivered`,
        );
        return committed;
      } finally {
        await sql("COMMIT");
      }
    })();
    // The waiting consumer takes the row next: its lock names the duplicate's transaction, whose
    // ID was assigned after this one's.
    let duplicate = held;
    await until(
      async () => {
        duplicate = await sql(locker);
        return duplicate !== held;
      },
      target.deadlineMs,
      `${messageId}'s duplicate did not lock its message`,
    );
    // The waiting consumer holds the row's tuple lock, so this lock is granted only once the
    // duplicate's transaction has ended.
    await sql(row);
    return { ...read, since, duplicate };
  });
  // xmax holds the low 32 bits of a transaction ID, or a multixact's ID when several sessions lock
  // the row at once. Widened with this owner's epoch, it must name a transaction begun after this
  // owner's and since committed; a multixact's ID is refused here rather than attributed.
  const [transaction, status] = (
    await target.sql(
      `SELECT CASE WHEN x > s AND x < pg_snapshot_xmax(pg_current_snapshot()) THEN x::text || '|' || coalesce(pg_xact_status(x), '') ELSE '' END FROM (SELECT s, ((n - mod(n, 4294967296)) + ${duplicate} + CASE WHEN ${duplicate} < mod(n, 4294967296) THEN 4294967296 ELSE 0 END)::text::xid8 AS x FROM (SELECT '${since}'::xid8 AS s, '${since}'::numeric AS n) AS owner) AS widened`,
    )
  ).split("|");
  if (status !== "committed")
    throw new Error(
      `${messageId}'s duplicate left the row locked by ${duplicate}, not a transaction committed after this owner's lock (a multixact?)`,
    );
  // Events record their transaction's full ID.
  expect(
    await target.sql(
      `SELECT count(*) FROM clockgrove.events WHERE tenant_id='${target.scope.tenantId}' AND world_id='${target.scope.worldId}' AND timeline_id='${target.scope.timelineId}' AND transaction_id = '${transaction}'::xid8`,
    ),
  ).toBe("0");
  const after = await state();
  expect(after.consumed).toBe(true);
  expect(await records()).toBe(original);
  expect(await commandEffects(target.sql, target.commandId)).toBe("committed|t|1|1");
  return { messageId, journalHead };
}
