// test-tier: 0
// test-seconds: 2
// test-claim: A reaction message is consumed, and a death ends its character's talk and work,
//   wherever private events lie in the act; a message that differs from its receipt is refused.

import { computePayloadHash } from "@clockgrove/application";
import { PostgreSqlDispatchStore, PostgreSqlJournal } from "@clockgrove/persistence";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type JournalDatabase,
  journalRequest,
  openJournalDatabase,
  run,
} from "./journal-request.js";

/** An event of an act: its type and privacy class. */
type Recorded = readonly [type: string, privacyClass: string];
const open: Recorded = ["visitor.use", "public_scene"];
const death: Recorded = ["lifecycle.died", "public_scene"];
const hearing: Recorded = ["visitor.hearing", "operator_evidence"];
const sense: Recorded = ["visitor.sense", "operator_evidence"];
const holding: Recorded = ["visitor.holding", "operator_evidence"];

let database: JournalDatabase;
beforeAll(async () => {
  database = await openJournalDatabase(1);
});
afterAll(() => database?.close());

/** Commits an act of `events` with its message; whoever dies in it is called `name`. */
async function commit(name: string, events: readonly Recorded[]) {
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
      through.push(
        await database.truth(`SELECT event_id FROM clockgrove.events
          WHERE tenant_id='tenant-j-a' AND partition_sequence=${sequence}`),
      );
    },
  );
  return { disposition, through };
}

it("consumes an act's message wherever its private events lie", async () => {
  const orders: Record<string, readonly Recorded[]> = {
    "public-hearing": [open, hearing],
    "public-hearing-public": [open, hearing, open],
    "public-sense": [open, sense],
    "public-sense-public": [open, sense, open],
    "public-holding": [open, holding],
    "public-holding-public": [open, holding, open],
    "public-public": [open, open],
    "private-first": [hearing, sense, holding, open],
  };
  for (const [name, events] of Object.entries(orders)) {
    const { envelope } = await commit(name, events);
    expect(await consume(envelope), name).toEqual({ disposition: "consumed", through: [] });
    expect(await consume(envelope), name).toEqual({ disposition: "duplicate", through: [] });
  }
});

it("ends a dead character's sessions, activations and jobs wherever private events lie", async () => {
  const orders: Record<string, readonly [events: readonly Recorded[], through: number]> = {
    "death-alone": [[open, death], 1],
    "death-hearing": [[open, death, hearing], 1],
    "death-holding": [[open, death, holding], 1],
    "death-hearing-public": [[open, death, hearing, open], 3],
    "sense-death-holding-public": [[sense, open, death, holding, open], 4],
  };
  for (const [index, [name, [events, through]]] of Object.entries(orders).entries()) {
    const scope = "'tenant-j-a','world-j-a','timeline-j-a','space-j-a'";
    await database.truth(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
      VALUES ('tenant-j-a','${name}','principal-j-a','listener');
      INSERT INTO clockgrove.conversation_sessions
      (tenant_id,world_id,timeline_id,space_id,partition_id,session_id,actor_id,voice_mode)
      VALUES (${scope},'partition-j-a','${name}','${name}','cognitive');
      INSERT INTO clockgrove.actor_activation_policies
      (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,configurations)
      VALUES (${scope},'${name}','principal-j-a','[{"enabled":true}]');
      INSERT INTO clockgrove.actor_activations
      (tenant_id,world_id,timeline_id,space_id,actor_id,causal_root,activation_id,principal_id,
       configuration_id,reason,evidence,session_id,message_id,input,status,outcome)
      VALUES (${scope},'${name}','root','${name}','principal-j-a','wake',
       '{"kind":"operator","commandId":"before-death"}','operator request',
       '${name}','message','Consider the world','pending','admitted');
      INSERT INTO clockgrove.consolidation_jobs
      (tenant_id,world_id,timeline_id,space_id,actor_id,consolidation_id,slot,simulation_time,
       policy_version,state,reserved_microusd,principal_id)
      VALUES (${scope},'${name}','consolidation:${String(index).repeat(64)}',1,1,'1','requested',0,'principal-j-a')`);
    const { envelope, commandId } = await commit(name, events);
    expect(await consume(envelope), name).toEqual({
      disposition: "consumed",
      through: [`${commandId}:event:${through}`],
    });
    expect(
      await database.truth(`SELECT s.state, p.configurations #>> '{0,enabled}', a.status, a.outcome, j.state, j.reason
        FROM clockgrove.conversation_sessions s
        JOIN clockgrove.actor_activation_policies p USING (tenant_id,actor_id)
        JOIN clockgrove.actor_activations a USING (tenant_id,actor_id)
        JOIN clockgrove.consolidation_jobs j USING (tenant_id,actor_id) WHERE s.actor_id='${name}'`),
      name,
    ).toBe("locked|false|completed|actor_dead|failed|actor_dead");
  }
});

it("refuses a message that differs from its receipt or an act with other private events", async () => {
  const { envelope, dispatchId, commandId } = await commit("changed", [open, hearing, open]);
  const refused = async (label: string, message: object = envelope) =>
    expect(await consume(message), label).toEqual({ disposition: "invalid", through: [] });
  const { eventId } = envelope.payload;
  for (const eventCount of [1, 3])
    await refused(`count ${eventCount}`, { ...envelope, payload: { eventId, eventCount } });
  /** Stores a changed fact, sees the message refused, and puts the fact back. */
  const changed = async (
    label: string,
    table: string,
    [column, to, from]: readonly [string, string, string],
    row: string,
    message?: object,
  ) => {
    const set = (value: string) =>
      database.truth(`SET session_replication_role=replica;
        UPDATE clockgrove.${table} SET ${column}=${value} WHERE ${row}`);
    await set(to);
    await refused(label, message);
    await set(from);
  };
  const ids = [0, 1, 2].map((index) => `'${commandId}:event:${index}'`);
  const receipt = `command_id='${commandId}'`;
  const kept = `ARRAY[${ids}]`;
  for (const [label, other] of [
    ["ids without the hearing", [ids[0], ids[2]]],
    ["ids in another order", [ids[0], ids[2], ids[1]]],
  ] as const)
    await changed(
      label,
      "command_receipts",
      ["canonical_event_ids", `ARRAY[${other}]`, kept],
      receipt,
    );
  const stored = (count: number) => `'${JSON.stringify({ eventId, eventCount: count })}'`;
  await changed(
    "stored count of every event",
    "event_dispatches",
    ["payload", stored(3), stored(2)],
    `dispatch_id='${dispatchId}'`,
    { ...envelope, payload: { eventId, eventCount: 3 } },
  );
  for (const column of ["space_id", "partition_id"]) {
    const place = `'${column.replace("_id", "")}-j-a'`;
    await changed(column, "events", [column, "'elsewhere'", place], `event_id=${ids[1]}`);
  }
  expect((await consume(envelope)).disposition).toBe("consumed");
  for (const [name, event] of Object.entries<Recorded>({
    "unlisted-type": ["visitor.secret", "operator_evidence"],
    "listed-type-elsewhere": ["visitor.hearing", "conversation"],
    "private-death": ["lifecycle.died", "operator_evidence"],
    cognition: ["visitor.sense", "private_cognition"],
  })) {
    const other = await commit(name, [open, hearing, open]);
    await database.truth(`SET session_replication_role=replica;
      UPDATE clockgrove.events SET event_type='${event[0]}', privacy_class='${event[1]}'
      WHERE event_id='${other.commandId}:event:1'`);
    await refused(name, other.envelope);
  }
});
