// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: A reaction message is consumed, and a death ends its character's talk and work,
//   wherever private events lie in the act; a message that differs from its receipt is refused.
import { computePayloadHash } from "@clockgrove/application";
import { PostgreSqlDispatchStore, PostgreSqlJournal } from "@clockgrove/persistence";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  actorWork,
  actorWorkState,
  ENDED_WORK,
  type JournalDatabase,
  journalRequest,
  openJournalDatabase,
  run,
} from "./journal-request.js";

/** The events of an act, by the names its order joins. */
const EVENTS: Record<string, readonly [type: string, privacyClass: string]> = {
  public: ["visitor.use", "public_scene"],
  death: ["lifecycle.died", "public_scene"],
  hearing: ["visitor.hearing", "operator_evidence"],
  sense: ["visitor.sense", "operator_evidence"],
  holding: ["visitor.holding", "operator_evidence"],
};

let database: JournalDatabase;
beforeAll(async () => {
  database = await openJournalDatabase(1);
});
afterAll(() => database?.close());

/** Commits an act of the events `order` names, with its message; whoever dies in it is called `name`. */
async function commit(order: string, name = order) {
  const events = order.split("-").map((event) => EVENTS[event]!);
  const request = journalRequest("a", name, "public_scene", ["public_scene", "operator_evidence"]);
  const id = (index: number) => `command-${name}:event:${index}`;
  const eventId = id(events.findIndex(([, privacyClass]) => privacyClass === "public_scene"));
  request.events = events.map(([type, privacyClass], index) => {
    const payload = type === "lifecycle.died" ? { lifecycleActorId: name } : { index };
    return {
      ...request.events[0]!,
      eventId: id(index),
      type,
      privacyClass,
      payload,
      payloadHash: computePayloadHash(payload),
    };
  });
  const eventCount = events.filter(([, privacyClass]) => privacyClass === "public_scene").length;
  const dispatchId = `command-${name}:dispatch:world-reactions`;
  request.dispatches = [
    { ...request.dispatches[0], dispatchId, eventId, payload: { eventId, eventCount } },
  ];
  await run(new PostgreSqlJournal(database.clients[0]!), request);
  const envelope = {
    ...{ schemaVersion: 2, messageId: dispatchId, channel: "world-reactions" },
    ...{ tenantId: "tenant-j-a", worldId: "world-j-a", timelineId: "timeline-j-a" },
    ...{ sourceEventId: eventId, correlationId: `correlation-${name}` },
    payload: { eventId, eventCount },
  };
  return { envelope, dispatchId, commandId: `command-${name}` };
}

/** Consumes a message, noting the events a death was caught up through. */
async function consume(envelope: object) {
  const through: string[] = [];
  const disposition = await new PostgreSqlDispatchStore(database.clients[0]!).consumeWorldReaction(
    envelope as never,
    async (_, __, sequence) => {
      const caught = `tenant_id='tenant-j-a' AND partition_sequence=${sequence}`;
      through.push(await database.truth(`SELECT event_id FROM clockgrove.events WHERE ${caught}`));
    },
  );
  return { disposition, through };
}

it("consumes a message, and ends a dead character's work, wherever private events lie", async () => {
  /** Each order, with the event a death in it is caught up through. */
  const orders: Record<string, readonly number[]> = {
    "public-hearing": [],
    "public-hearing-public": [],
    "public-sense": [],
    "public-sense-public": [],
    "public-holding": [],
    "public-holding-public": [],
    "public-public": [],
    "hearing-sense-holding-public": [],
    "public-death": [1],
    "public-death-hearing": [1],
    "public-death-holding": [1],
    "public-death-hearing-public": [3],
    "sense-public-death-holding-public": [4],
  };
  const place = "'tenant-j-a','world-j-a','timeline-j-a','space-j-a','principal-j-a'";
  for (const [index, [order, caughtUp]] of Object.entries(orders).entries()) {
    await database.truth(actorWork(place, "'partition-j-a'", order, index));
    const { envelope, commandId } = await commit(order);
    const through = caughtUp.map((event) => `${commandId}:event:${event}`);
    expect(await consume(envelope), order).toEqual({ disposition: "consumed", through });
    expect(await consume(envelope), order).toEqual({ disposition: "duplicate", through: [] });
    expect(await database.truth(actorWorkState(order)), order).toBe(
      caughtUp.length ? ENDED_WORK : "active|true|pending|admitted|requested|",
    );
  }
});

it("refuses a message that differs from its receipt or an act with other private events", async () => {
  const { envelope, dispatchId, commandId } = await commit("public-hearing-public", "changed");
  const refused = async (label: string, message: object = envelope) =>
    expect(await consume(message), label).toEqual({ disposition: "invalid", through: [] });
  const { eventId } = envelope.payload;
  for (const eventCount of [1, 3])
    await refused(`count ${eventCount}`, { ...envelope, payload: { eventId, eventCount } });
  const ids = [0, 1, 2].map((index) => `'${commandId}:event:${index}'`);
  const stored = (count: number) => `'${JSON.stringify({ eventId, eventCount: count })}'`;
  const receipt = ["command_receipts", `command_id='${commandId}'`, "canonical_event_ids"] as const;
  const hearing = ["events", `event_id=${ids[1]}`] as const;
  const dispatch = ["event_dispatches", `dispatch_id='${dispatchId}'`, "payload"] as const;
  const every = { ...envelope, payload: { eventId, eventCount: 3 } };
  // Stores a changed fact, sees the message refused, and puts the fact back.
  for (const [label, [table, row, column], to, from, message] of [
    ["ids without the hearing", receipt, `ARRAY[${ids[0]},${ids[2]}]`, `ARRAY[${ids}]`],
    ["ids in another order", receipt, `ARRAY[${ids[0]},${ids[2]},${ids[1]}]`, `ARRAY[${ids}]`],
    ["space", [...hearing, "space_id"], "'elsewhere'", "'space-j-a'"],
    ["partition", [...hearing, "partition_id"], "'elsewhere'", "'partition-j-a'"],
    ["stored count of every event", dispatch, stored(3), stored(2), every],
  ] as const) {
    const set = (value: string) =>
      database.truth(`SET session_replication_role=replica;
        UPDATE clockgrove.${table} SET ${column}=${value} WHERE ${row}`);
    await set(to);
    await refused(label, message);
    await set(from);
  }
  expect((await consume(envelope)).disposition).toBe("consumed");
  for (const [name, event] of Object.entries({
    "unlisted-type": ["visitor.secret", "operator_evidence"],
    "listed-type-elsewhere": ["visitor.hearing", "conversation"],
    "private-death": ["lifecycle.died", "operator_evidence"],
    cognition: ["visitor.sense", "private_cognition"],
  })) {
    const other = await commit("public-hearing-public", name);
    await database.truth(`SET session_replication_role=replica;
      UPDATE clockgrove.events SET event_type='${event[0]}', privacy_class='${event[1]}'
      WHERE event_id='${other.commandId}:event:1'`);
    await refused(name, other.envelope);
  }
});
