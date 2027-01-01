// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 1.1
// test-claim: Each committed event dispatches exactly once despite lost hints, duplicate sweeps and
//   crashes before settle
import { DispatchHintNotifier, type DispatchStore, sweepDispatches } from "@clockgrove/application";
import type { QueueEnvelope } from "@clockgrove/contracts";
import { PostgreSqlDispatchStore, PostgreSqlJournal } from "@clockgrove/persistence";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  type RuntimeEnvironment,
  sweepDueWorldReactions,
  sweepWorldReactions,
} from "../src/cloudflare-entry.js";

import {
  authorization,
  type JournalDatabase,
  journalRequest,
  openJournalDatabase,
  run,
} from "./journal-request.js";

let db: JournalDatabase;
let stores: PostgreSqlDispatchStore[];
const journal = (notifier?: DispatchHintNotifier, hooks = {}) =>
  new PostgreSqlJournal(db.clients[0]!, notifier, hooks);
const command = (name: string) => journalRequest("a", name, "public_scene", ["public_scene"]);
// The fake queue records every publish in order, and fails while `failing` is set.
const published: QueueEnvelope<unknown>[] = [];
const publisher = {
  failing: false,
  async publish(message: QueueEnvelope<unknown>) {
    if (this.failing) throw new Error("queue unavailable");
    published.push(message);
  },
};
const sent = () => published.map((message) => `${message.messageId}@${message.attemptHint}`);

beforeAll(async () => {
  db = await openJournalDatabase(5);
  stores = db.clients.slice(1).map((client) => new PostgreSqlDispatchStore(client));
}, 60_000);
afterAll(() => db?.close());
beforeEach(() => void (published.length = 0));

describe("committed events dispatch exactly once", () => {
  it("lost hint: nothing is published until a sweep, which publishes once; the hint path delivers immediately", async () => {
    const lostResponse = journal(undefined, {
      afterCommit: () => Promise.reject(new Error("response lost")),
    });
    await expect(run(lostResponse, command("lost-1"))).rejects.toThrow("response lost");
    await run(
      journal(new DispatchHintNotifier(() => Promise.reject(new Error("hint lost")))),
      command("lost-2"),
    );
    expect(published).toEqual([]);
    expect(await sweep()).toMatchObject({ delivered: 2 });
    expect(await sweep()).toMatchObject({ delivered: 0 });
    expect(sent()).toEqual(["dispatch-lost-1-j-a@1", "dispatch-lost-2-j-a@1"]);
    await run(journal(new DispatchHintNotifier(() => sweep())), command("hinted"));
    expect(sent().at(-1)).toBe("dispatch-hinted-j-a@1");
    expect(await statuses()).toBe("delivered:1:3");
  });

  it("duplicate sweeps: four concurrent sweeps on separate connections publish each dispatch once", async () => {
    const names = Array.from({ length: 8 }, (_, index) => `many-${index}`);
    for (const name of names) await run(journal(), command(name));
    await Promise.all(stores.map((store) => sweep(store)));
    expect(sent().sort()).toEqual(names.map((name) => `dispatch-${name}-j-a@1`).sort());
    expect(await statuses()).toBe("delivered:1:11");
  });

  it("crash after publish before settle: republished under the same messageId and delivered once", async () => {
    await run(journal(), command("crash"));
    const crashing: DispatchStore = {
      claim: (request) => stores[0]!.claim(request),
      settle: () => Promise.reject(new Error("crashed")),
    };
    await expect(sweepDispatches(sweepRequest(0), { store: crashing, publisher })).rejects.toThrow(
      "crashed",
    );
    expect(await sweep(stores[1], 0)).toMatchObject({ delivered: 1 });
    expect(sent()).toEqual(["dispatch-crash-j-a@1", "dispatch-crash-j-a@2"]);
    expect(await statuses("crash")).toBe("delivered:2:1");
  });

  it("publisher failure retries, then ends failed with last_error_class after maxAttempts", async () => {
    await run(journal(), command("flaky"));
    publisher.failing = true;
    const result = await sweep().finally(() => (publisher.failing = false));
    expect(result).toEqual({ delivered: 0, retried: 2, failed: 1, stale: 0 });
    expect(await statuses("flaky", "last_error_class")).toBe("failed:3:retryable");
  });

  it("a Queues send outage leaves the row retrying, past any attempt bound, until the Queue answers", async () => {
    await run(journal(), command("outage"));
    for (let sweeps = 0; sweeps < 6; sweeps += 1) {
      publisher.failing = true;
      expect(await worldReactionSweep()).toEqual({ delivered: 0, retried: 1, failed: 0, stale: 0 });
      await db.truth(
        `UPDATE clockgrove.event_dispatches SET next_attempt_at=now() WHERE tenant_id='tenant-j-a'`,
      );
    }
    publisher.failing = false;
    expect(await worldReactionSweep()).toEqual({ delivered: 1, retried: 0, failed: 0, stale: 0 });
    expect(await statuses("outage", "last_error_class")).toBe("delivered:7:retryable");
  });

  it("a message over the Queues 128 KB limit fails at once as permanent", async () => {
    await run(journal(), command("big"));
    await db.truth(
      `UPDATE clockgrove.event_dispatches SET payload=jsonb_build_object('x', repeat('x', 131072)) WHERE tenant_id='tenant-j-a'`,
    );
    expect(await worldReactionSweep()).toEqual({ delivered: 0, retried: 0, failed: 1, stale: 0 });
    expect(await statuses("big", "last_error_class")).toBe("failed:1:permanent");
    expect(published).toEqual([]);
  });

  it("publication retry delays double to the store ceiling before an operator-visible failure", async () => {
    await run(journal(), command("bounded-backoff"));
    const delays: number[] = [];
    const durableStore = stores[0];
    if (durableStore === undefined) throw new Error("dispatch fixture store absent");
    const store: DispatchStore = {
      claim: (request) => durableStore.claim(request),
      settle: async (authorization, settlement) => {
        if (settlement.outcome === "retry") delays.push(settlement.retryAfterMs);
        return durableStore.settle(authorization, settlement);
      },
    };
    publisher.failing = true;
    try {
      // Exponent 17 is the first 1-second doubling above the existing one-day cap;
      // the following attempt reaches this test's terminal boundary.
      for (const priorAttempt of [0, 1, 17, 18]) {
        await db.truth(
          `UPDATE clockgrove.event_dispatches SET attempts=${priorAttempt}, next_attempt_at=now() WHERE dispatch_id='dispatch-bounded-backoff-j-a'`,
        );
        await sweepDispatches(
          { ...sweepRequest(), retryAfterMs: 1_000, maxAttempts: 19 },
          { store, publisher },
        );
      }
    } finally {
      publisher.failing = false;
    }
    expect(delays).toEqual([1_000, 2_000, 86_400_000]);
    expect(await statuses("bounded-backoff", "last_error_class")).toBe("failed:19:retryable");
  });

  it("an operator's reconcile sweeps what the cron would for its world alone", async () => {
    await run(journal(), command("reconcile-a"));
    await run(journal(), journalRequest("b", "reconcile-b", "public_scene", ["public_scene"]));
    const due = (world?: { tenantId: string; worldId: string }) =>
      sweepDueWorldReactions(
        queueEnvironment(),
        db.clients[0]!,
        (error) => {
          throw error;
        },
        world,
      );
    // The operator's world only: tenant B's due row is the cron's.
    expect(await due({ tenantId: "tenant-j-a", worldId: "world-j-a" })).toEqual({
      delivered: 1,
      retried: 0,
      failed: 0,
      stale: 0,
      principalFailures: 0,
    });
    expect(sent()).toEqual(["dispatch-reconcile-a-j-a@1"]);
    expect(await due()).toMatchObject({ delivered: 1, principalFailures: 0 });
    expect(sent()).toEqual(["dispatch-reconcile-a-j-a@1", "dispatch-reconcile-b-j-b@1"]);
    // Nothing is due any more, for the operator or the cron.
    expect(await due({ tenantId: "tenant-j-a", worldId: "world-j-a" })).toMatchObject({
      delivered: 0,
    });
    expect(await due()).toMatchObject({ delivered: 0 });
  });
});

it("packs a page and retries only the refused batch with constant database calls", async () => {
  const batches: string[][] = [];
  const sendBatch = async (messages: readonly { body: QueueEnvelope<unknown> }[]) => {
    batches.push(messages.map(({ body }) => body.messageId));
    if (batches.length === 2) throw new Error("unavailable");
  };
  const env = {
    WORLD_REACTIONS_QUEUE: {
      sendBatch,
      send: (body: QueueEnvelope<unknown>) => sendBatch([{ body }]),
    },
  } as unknown as RuntimeEnvironment;
  let trips = 0;
  const store = new PostgreSqlDispatchStore({
    query(sql, values) {
      trips++;
      return db.clients[1]!.query(sql, values);
    },
  });
  const drain = () => sweepWorldReactions(env, store, sweepRequest().authorization, 1000);
  await run(journal(), command("single"));
  await drain();
  const one = trips;
  batches.length = trips = 0;
  for (let i = 0; i < 202; i++) await run(journal(), command(`page-${i}`));
  await db.truth(
    "UPDATE clockgrove.event_dispatches SET payload=jsonb_build_object('x', repeat('x', 131072)) WHERE dispatch_id='dispatch-page-2-j-a'",
  );
  const result = await drain();
  expect(one).toBe(12);
  expect(trips).toBe(one);
  expect(result).toEqual({ delivered: 101, retried: 100, failed: 1, stale: 0 });
  expect(batches.map((batch) => batch.length)).toEqual([100, 100, 1]);
  expect(new Set(batches.flat()).size).toBe(201);
  expect(await statuses("page-2", "last_error_class")).toBe("failed:1:permanent");
  await db.truth(
    "UPDATE clockgrove.event_dispatches SET next_attempt_at=now() WHERE status='pending'",
  );
  expect(await drain()).toEqual({ delivered: 100, retried: 0, failed: 0, stale: 0 });
  expect(batches.slice(3).map((batch) => batch.sort())).toEqual([batches[1]!.sort()]);
});

it("keeps the committed page when the next claim times out", async () => {
  const names = ["timeout-a", "timeout-b", "timeout-c"];
  for (const name of names) await run(journal(), command(name));
  const durable = stores[0]!;
  const controller = new AbortController();
  const store: DispatchStore = {
    claim(request) {
      controller.signal.throwIfAborted();
      controller.abort(new Error("deadline"));
      return durable.claim(request);
    },
    settle: (authorization, settlement) => durable.settle(authorization, settlement),
    settlePage: (authorization, settlements) => durable.settlePage(authorization, settlements),
  };
  await expect(sweepDispatches(sweepRequest(0), { store, publisher })).rejects.toThrow("deadline");
  expect(sent()).toHaveLength(2);
  expect(await sweep(stores[1], 0)).toEqual({ delivered: 1, failed: 0, retried: 0, stale: 0 });
  expect(sent().sort()).toEqual(names.map((name) => `dispatch-${name}-j-a@1`));
});

function sweepRequest(leaseMs = 3_600_000) {
  const request = {
    channel: "world-reactions",
    limit: 2,
    leaseOwner: "sweeper",
    maxAttempts: 3,
    retryAfterMs: 0,
  } as const;
  return { ...request, leaseMs, authorization: authorization("a", ["public_scene"]) as never };
}

function queueEnvironment() {
  const queue = {
    send: (message: unknown) => publisher.publish(message as QueueEnvelope<unknown>),
  };
  return { WORLD_REACTIONS_QUEUE: queue } as unknown as RuntimeEnvironment;
}

function worldReactionSweep() {
  return sweepWorldReactions(queueEnvironment(), stores[0]!, sweepRequest().authorization, 2);
}

function sweep(store = stores[0]!, leaseMs?: number) {
  return sweepDispatches(sweepRequest(leaseMs), { store, publisher });
}

/** `status:attempts:<last column>` groups of tenant A's dispatches, or of one of them. */
function statuses(name?: string, last = "count(*)"): Promise<string> {
  const filter = name === undefined ? "" : `AND dispatch_id = 'dispatch-${name}-j-a'`;
  const groups = last === "count(*)" ? "status, attempts" : `status, attempts, ${last}`;
  return db.truth(
    `SELECT string_agg(concat_ws(':', status, attempts, value), '|') FROM (SELECT status, attempts, ${last} AS value
       FROM clockgrove.event_dispatches WHERE tenant_id = 'tenant-j-a' ${filter} GROUP BY ${groups}) AS grouped`,
  );
}
