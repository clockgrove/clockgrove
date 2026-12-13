import { expect } from "vitest";
import { advanceCommand } from "../../../apps/runtime/test/world-fixture.js";
import {
  DURABLE_SNAPSHOT,
  type NativeWorldOwner,
} from "../../../apps/runtime/test/world-owner/native-harness.js";
import {
  type CanonicalNode,
  decodeCanonicalNode,
  worldStateHash,
} from "../../../packages/application/src/index.js";
import { decodeRecordedWhy } from "../../../packages/contracts/src/index.js";
import type { WorldState } from "../../../packages/domain/src/index.js";

type Advance = [string, bigint];

/** Borrow the rain journey's world; none of these boundaries needs a second birth. */
export async function durableNorthStarFaults(
  owner: NativeWorldOwner,
  decisionCommandId: string,
  converge: () => Promise<void>,
  waitFor: (probe: () => Promise<boolean>) => Promise<void>,
  taught?: { step: bigint; preserved: (requested?: Advance) => Promise<void>; commands: string[] },
) {
  return owner.withSqlClient(async (client) => {
    const completed: string[] = [];
    const { sql } = owner;
    const durable = async () =>
      ((await client.query(`${DURABLE_SNAPSHOT} AS durable`)).rows[0] as { durable: string })
        .durable;
    const query = new URLSearchParams(owner.scope);
    const inspect = async () => {
      const response = await owner.request("/v1/runtime/why", {
        version: 1,
        ...owner.scope,
        commandId: decisionCommandId,
      });
      expect(response.status).toBe(200);
      const why = decodeRecordedWhy(response.body);
      expect(why).toMatchObject({
        ...owner.scope,
        commandId: decisionCommandId,
        receiptStatus: "committed",
        entry: { kind: "command" },
        traces: { status: "available" },
      });
      return why;
    };
    const why = await inspect();
    expect(why.traces.drafts.some((draft) => draft.objectId === "fixture.keeper")).toBe(true);
    const baseline = (
      await client.query(
        "SELECT (SELECT jsonb_agg(to_jsonb(m) ORDER BY membership_id)::text FROM clockgrove.world_memberships m) AS attribution, (SELECT jsonb_agg(to_jsonb(e) ORDER BY event_id)::text FROM clockgrove.cognitive_events e WHERE actor_id='fixture.keeper') AS memories",
      )
    ).rows[0] as { attribution: string; memories: string };
    const { attribution, memories } = baseline;
    const originalMemoryIds = JSON.parse(memories).map((row: { event_id: string }) => row.event_id);
    const settle = async () => {
      expect((await owner.request(`/scene/rule-passes?${query}`, null)).body).toEqual({
        settled: true,
      });
      expect((await owner.request(`/scene/perception-passes?${query}`, null)).status).toBe(200);
    };
    const preserved = async (requested?: Advance) => {
      await settle();
      if (taught) return taught.preserved(requested);
      const recorded = await inspect();
      // Descendant links and schedule completion evolve as later commands commit.
      expect(recorded.traces).toEqual(why.traces);
      const retained = (
        await client.query(
          "SELECT (SELECT jsonb_agg(to_jsonb(m) ORDER BY membership_id)::text FROM clockgrove.world_memberships m) AS attribution, (SELECT jsonb_agg(to_jsonb(e) ORDER BY event_id)::text FROM clockgrove.cognitive_events e WHERE event_id = ANY($1::text[])) AS memories, (SELECT count(*)::text FROM clockgrove.run_steps WHERE kind='model_attempt') AS attempts",
          [originalMemoryIds],
        )
      ).rows[0] as { attribution: string; memories: string; attempts: string };
      expect(retained).toEqual({ attribution, memories, attempts: "0" });
      await converge();
    };
    const advance = async (id: string) => {
      const time = BigInt(
        await sql("SELECT simulation_time::text FROM clockgrove.partition_states"),
      );
      return advanceCommand(owner.world, id, time + (taught?.step ?? 60000n), null);
    };

    // Terminate the actual canonical writer, without affecting another fixture's database/server.
    const interrupted = await advance("north-star-postgres-interruption");
    await settle();
    const before = await durable();
    const prior = JSON.parse(before).states[0] as { revision: number; simulation_time: number };
    const targetTime = BigInt(prior.simulation_time) + (taught?.step ?? 60000n);
    await sql(
      "CREATE FUNCTION clockgrove.north_star_disconnect() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); RETURN NEW; END $$; CREATE TRIGGER north_star_disconnect BEFORE UPDATE ON clockgrove.partition_states FOR EACH ROW EXECUTE FUNCTION clockgrove.north_star_disconnect()",
    );
    try {
      expect(await owner.submit(interrupted)).toEqual({
        status: 500,
        body: { error: "world_command_failed" },
      });
      expect(await durable()).toBe(before);
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id='north-star-postgres-interruption'",
        ),
      ).toBe("0");
    } finally {
      await sql(
        "DROP TRIGGER north_star_disconnect ON clockgrove.partition_states; DROP FUNCTION clockgrove.north_star_disconnect()",
      );
    }
    expect((await owner.submit(interrupted)).status).toBe(200);
    const retried = (
      await client.query(
        "SELECT r.command_id, r.status, r.result, r.canonical_event_ids, s.revision::text, s.simulation_time::text, s.state_hash, s.document, (SELECT count(*)::int FROM clockgrove.events e WHERE e.command_id=r.command_id) AS event_count FROM clockgrove.command_receipts r CROSS JOIN clockgrove.partition_states s WHERE r.command_id='north-star-postgres-interruption'",
      )
    ).rows as readonly {
      command_id: string;
      status: string;
      result: unknown;
      canonical_event_ids: string[];
      revision: string;
      simulation_time: string;
      state_hash: string;
      document: CanonicalNode;
      event_count: number;
    }[];
    expect(retried).toHaveLength(1);
    const receipt = retried[0]!;
    expect(receipt.event_count).toBeGreaterThan(0);
    const expectedRevision = (BigInt(prior.revision) + BigInt(receipt.event_count)).toString();
    expect(receipt).toMatchObject({
      command_id: "north-star-postgres-interruption",
      status: "committed",
      revision: expectedRevision,
      simulation_time: targetTime.toString(),
      result: {
        value: {
          status: "committed",
          revision: expectedRevision,
          simulationTime: targetTime.toString(),
          complete: true,
          eventCount: receipt.event_count,
          stateHash: receipt.state_hash,
        },
      },
    });
    expect(receipt.canonical_event_ids).toHaveLength(receipt.event_count);
    const state = (decodeCanonicalNode(receipt.document) as { state: WorldState }).state;
    expect(state.revision).toBe(BigInt(expectedRevision));
    expect(state.simulationTime).toBe(targetTime);
    expect(worldStateHash(state)).toBe(receipt.state_hash);
    taught?.commands.push(interrupted.commandId);
    await preserved([interrupted.commandId, targetTime]);
    completed.push("PostgreSQL/Hyperdrive interruption");

    // SpaceDO's native fixture drops the delivery ledger while retaining socket attachments,
    // the local ledger-loss boundary from scene-delivery.postgres.test.ts.
    const attachments = await owner.request(`/scene/attachments?${query}`, null);
    expect(attachments.status).toBe(200);
    expect(Array.isArray(attachments.body) && attachments.body.length).toBe(2);
    expect(await owner.request(`/scene/reset?${query}`, null)).toEqual({
      status: 200,
      body: { reset: true },
    });
    const hibernation = await advance("north-star-hibernation");
    expect((await owner.submit(hibernation)).status).toBe(200);
    taught?.commands.push(hibernation.commandId);
    const hibernationTime = (hibernation.payload as { targetTime: bigint }).targetTime;
    await preserved([hibernation.commandId, hibernationTime]);
    completed.push("socket delivery-ledger loss");

    const messageId = "north-star-hibernation:dispatch:world-reactions";
    await waitFor(
      async () =>
        (await sql(
          "SELECT count(*) FROM clockgrove.event_dispatches WHERE channel='world-reactions' AND (consumed_at IS NULL OR status <> 'delivered' OR settled_at IS NULL)",
        )) === "0",
    );
    const envelope = JSON.parse(
      await sql(
        `SELECT jsonb_build_object('schemaVersion',2,'messageId',d.dispatch_id,'channel',d.channel,'tenantId',d.tenant_id,'worldId',d.world_id,'timelineId',d.timeline_id,'sourceEventId',d.event_id,'correlationId',e.correlation_id,'attemptHint',d.attempts,'payload',d.payload)::text FROM clockgrove.event_dispatches d JOIN clockgrove.events e ON e.tenant_id=d.tenant_id AND e.event_id=d.event_id WHERE d.dispatch_id='${messageId}'`,
      ),
    );
    const committed = await durable();
    const consumedAt = await sql(
      `SELECT consumed_at::text FROM clockgrove.event_dispatches WHERE dispatch_id='${messageId}'`,
    );
    let offset = 0;
    await waitFor(async () => {
      const transport = await owner.request("/dispatches/transport", {});
      expect(transport.status).toBe(200);
      const records = transport.body as { messageId?: string }[];
      if (!records.some((record) => record.messageId === messageId)) return false;
      expect(records.filter((record) => record.messageId === messageId)).toEqual([
        { messageId, attempt: 1, disposition: "ack" },
      ]);
      offset = records.length;
      return true;
    });
    const poison = { ...envelope, messageId: "north-star-missing-dispatch" };
    await owner.enqueue([envelope, poison]);
    await waitFor(async () => {
      const dlq = await owner.request("/dispatches/dlq", {});
      if (!Array.isArray(dlq.body) || dlq.body.length === 0) return false;
      expect(dlq).toEqual({ status: 200, body: [{ body: poison, attempts: 1 }] });
      return true;
    });
    await waitFor(async () => {
      const transport = await owner.request("/dispatches/transport", {});
      expect(transport.status).toBe(200);
      const dispositions = (transport.body as { messageId?: string }[])
        .slice(offset)
        .filter((record) => record.messageId === messageId);
      if (dispositions.length === 0) return false;
      expect(dispositions).toEqual([{ messageId, attempt: 1, disposition: "ack" }]);
      return true;
    });
    expect(await durable()).toBe(committed);
    expect(
      await sql(
        `SELECT consumed_at::text FROM clockgrove.event_dispatches WHERE dispatch_id='${messageId}'`,
      ),
    ).toBe(consumedAt);
    await preserved();
    completed.push("Queue duplicate/DLQ");
    return completed;
  });
}
