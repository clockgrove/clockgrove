// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 0.4
// test-claim: Branch partitions compete for one event budget, roll back over-cap commands and leave
//   live writes independent
import { readFile } from "node:fs/promises";
import { type JournalExecuteRequest, replayJournal } from "@clockgrove/application";
import {
  encodeRequest,
  PostgreSqlJournal,
  PostgreSqlJournalEventReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { authorization, journalRequest, openJournalDatabase, run } from "./journal-request.js";

it("admits branch events atomically under the branch-wide limit, apart from live", async () => {
  const { clients, truth, close } = await openJournalDatabase(3);
  const [first, second, live] = clients.map((client) => new PostgreSqlJournal(client));
  try {
    await truth(`
      INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status)
        VALUES ('tenant-j-a', 'world-other', 'ready');
      INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, kind)
        VALUES ('tenant-j-a', 'world-j-a', 'branch-j-a', 'branch');
      INSERT INTO clockgrove.timeline_partitions (tenant_id, world_id, timeline_id, partition_id, space_id)
        VALUES ('tenant-j-a', 'world-j-a', 'branch-j-a', 'partition-j-a', 'space-j-a'),
               ('tenant-j-a', 'world-j-a', 'branch-j-a', 'partition-sibling', 'space-sibling');
      INSERT INTO clockgrove.streams (tenant_id, world_id, timeline_id, partition_id, space_id, stream_id)
        VALUES ('tenant-j-a', 'world-j-a', 'branch-j-a', 'partition-j-a', 'space-j-a', 'stream-j-a'),
               ('tenant-j-a', 'world-j-a', 'branch-j-a', 'partition-sibling', 'space-sibling', 'stream-sibling');
    `);
    const branch = (name: string, sibling = false) => {
      const request = journalRequest("a", name, "public_scene", ["public_scene"]);
      request.command.target.timelineId = "branch-j-a";
      request.authorityDecision.timelineId = "branch-j-a";
      if (sibling)
        request.route = {
          partitionId: "partition-sibling",
          spaceId: "space-sibling",
          streamId: "stream-sibling",
        };
      request.events = request.events.map((event) => ({ ...event, ...request.route }));
      request.dispatches = [];
      return request;
    };
    const liveRequest = (name: string) =>
      journalRequest("a", name, "public_scene", ["public_scene"]);
    const count = (timelineId: string) =>
      truth(`SELECT own_event_count FROM clockgrove.timelines WHERE timeline_id = '${timelineId}'`);
    await run(live!, liveRequest("branch-control-live"));
    const originalLiveBytes = () =>
      truth(
        "SELECT encode(event_bytes, 'hex') FROM clockgrove.events WHERE command_id = 'command-branch-control-live'",
      );
    const before = await originalLiveBytes();

    const otherWorld = branch("branch-other-world");
    otherWorld.command.target.worldId = "world-other";
    otherWorld.command.target.id = "world-other";
    otherWorld.authorityDecision.worldId = "world-other";
    await expect(run(first!, otherWorld)).rejects.toMatchObject({ code: "timeline_other_world" });

    const initial = branch("branch-initial");
    const recorded = await run(first!, initial);
    expect(recorded.events).toMatchObject([
      { timelineId: "branch-j-a", partitionId: "partition-j-a", partitionSequence: 1n },
    ]);
    expect(await count("branch-j-a")).toBe("1");
    await expect(
      withClientTransaction(
        clients[0]!,
        { authorization: authorization("a", ["public_scene"]) as never },
        () =>
          clients[0]!.query(
            "UPDATE clockgrove.timelines SET own_event_count = 0 WHERE timeline_id = 'branch-j-a'",
          ),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Exercise the production limit without writing the earlier 99,998 events into the fixture.
    await truth(
      "UPDATE clockgrove.timelines SET own_event_count = 99999 WHERE timeline_id = 'branch-j-a'",
    );
    const overflow = branch("branch-overflow", true);
    overflow.events.push({ ...overflow.events[0], eventId: "event-branch-overflow-extra" });
    await expect(run(second!, overflow)).rejects.toMatchObject({ code: "branch_event_limit" });
    expect(await count("branch-j-a")).toBe("99999");
    expect(
      await truth(`SELECT head_sequence FROM clockgrove.timeline_partitions
      WHERE timeline_id = 'branch-j-a' AND partition_id = 'partition-sibling'`),
    ).toBe("0");

    const candidates = [branch("branch-final-primary"), branch("branch-final-sibling", true)];
    const ongoingLive = run(live!, liveRequest("branch-live-during-race"));
    const contenders = await Promise.allSettled([
      run(first!, candidates[0]!),
      run(second!, candidates[1]!),
    ]);
    expect((await ongoingLive).events).toMatchObject([
      { timelineId: "timeline-j-a", commandId: "command-branch-live-during-race" },
    ]);
    expect(contenders.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const losing = contenders.findIndex(({ status }) => status === "rejected");
    expect(contenders[losing]).toMatchObject({
      status: "rejected",
      reason: { code: "branch_event_limit" },
    });
    expect(await count("branch-j-a")).toBe("100000");
    expect(await count("timeline-j-a")).toBe("0");
    expect(await originalLiveBytes()).toBe(before);
    expect(
      await truth("SELECT count(*) FROM clockgrove.events WHERE timeline_id = 'branch-j-a'"),
    ).toBe("2");
    expect(
      await truth(`SELECT count(*) FROM clockgrove.command_receipts
      WHERE command_id IN ('command-branch-other-world', 'command-branch-overflow', '${candidates[losing]!.command.commandId}')`),
    ).toBe("0");
    await expect(run(first!, branch("branch-full"))).rejects.toMatchObject({
      code: "branch_event_limit",
    });
    expect(await run(first!, initial)).toEqual(recorded);

    await truth(
      "UPDATE clockgrove.timelines SET state = 'archived' WHERE timeline_id = 'branch-j-a'",
    );
    await expect(run(first!, branch("branch-archived"))).rejects.toMatchObject({
      code: "branch_archived",
    });
    expect(await run(first!, initial)).toEqual(recorded);
    expect(await count("branch-j-a")).toBe("100000");
  } finally {
    await close();
  }
});

it("preserves the exact live event and receipt bytes when a branch command interleaves", async () => {
  const { clients, truth, close } = await openJournalDatabase(1);
  try {
    const append = (name: string, timelineId: string) => {
      const request = journalRequest("a", name, "public_scene", ["public_scene"]);
      request.command.target.timelineId = timelineId;
      request.authorityDecision.timelineId = timelineId;
      // Physical preview writes do not dispatch actor work.
      request.dispatches = [];
      const wire = encodeRequest(request as unknown as JournalExecuteRequest);
      return `pg_temp.append_fixture(decode('${Buffer.from(request.commandBytes).toString("hex")}', 'hex'),
        $request$${wire}$request$::jsonb)`;
    };
    const capture = `SELECT jsonb_build_object('event', encode(e.event_bytes,'hex'), 'receipt', to_jsonb(r), 'position', e.journal_position)
          INTO observed FROM clockgrove.events e JOIN clockgrove.command_receipts r USING (tenant_id,command_id)
         WHERE e.command_id='command-after'`;
    // Both alternatives run in a single real PostgreSQL statement. They share precisely the
    // same transaction and statement timestamps, including receipt admission and commit times.
    const rows = await truth(`
      CREATE TEMP TABLE observed_runs (evidence jsonb);
      CREATE FUNCTION pg_temp.append_fixture(command_bytes bytea, wire jsonb) RETURNS void
        LANGUAGE plpgsql AS $function$
        BEGIN
          SET LOCAL ROLE clockgrove_runtime;
          PERFORM clockgrove.execute_journal(command_bytes, wire, NULL);
          RESET ROLE;
        END $function$;
      DO $compare$
      DECLARE
        journal_sequence regclass := pg_get_serial_sequence('clockgrove.journal_events','journal_position');
        initial_position bigint;
        initial_called boolean;
        control jsonb;
        observed jsonb;
      BEGIN
        PERFORM set_config('app.tenant_id','tenant-j-a',true);
        PERFORM set_config('app.principal_id','principal-j-a',true);
        PERFORM set_config('app.trace_id','0123456789abcdef0123456789abcdef',true);
        PERFORM set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene"]}',true);
        PERFORM ${append("before", "timeline-j-a")};
        EXECUTE format('SELECT last_value,is_called FROM %s',journal_sequence) INTO initial_position,initial_called;
        BEGIN
          PERFORM ${append("after", "timeline-j-a")};
          ${capture};
          control := observed;
          RAISE EXCEPTION USING ERRCODE='ZX001';
        EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL;
        END;
        -- The subtransaction restored every table row. Sequences sit outside it; restore the
        -- identical starting point once, before the alternate history makes any write.
        PERFORM setval(journal_sequence, initial_position, initial_called);
        INSERT INTO clockgrove.timelines(tenant_id,world_id,timeline_id,kind)
          VALUES('tenant-j-a','world-j-a','branch-j-a','branch');
        INSERT INTO clockgrove.timeline_partitions(tenant_id,world_id,timeline_id,partition_id,space_id)
          VALUES('tenant-j-a','world-j-a','branch-j-a','partition-j-a','space-j-a');
        INSERT INTO clockgrove.streams(tenant_id,world_id,timeline_id,partition_id,space_id,stream_id)
          VALUES('tenant-j-a','world-j-a','branch-j-a','partition-j-a','space-j-a','stream-j-a');
        PERFORM ${append("branch-write", "branch-j-a")};
        PERFORM ${append("after", "timeline-j-a")};
        ${capture};
        INSERT INTO observed_runs VALUES (jsonb_build_array(control,observed));
      END $compare$;
      SELECT evidence FROM observed_runs`);
    const [control, interleaved] = JSON.parse(rows.split("\n").at(-1)!);
    expect(interleaved.receipt.created_at).toBe(control.receipt.created_at);
    expect(interleaved.receipt.committed_at).toBe(control.receipt.committed_at);
    // Preserve all envelope and receipt fields, including the event embedded in the retry response.
    expect.soft(interleaved.event).toBe(control.event);
    expect(interleaved.receipt).toEqual(control.receipt);
    expect(interleaved.position).toBe(control.position + 1);
    expect(interleaved.receipt.result).toMatchObject({
      receiptVersion: 2,
      events: [{ envelopeVersion: 3 }],
    });

    await truth(`
      INSERT INTO clockgrove.timeline_partitions(tenant_id,world_id,timeline_id,partition_id,space_id)
        VALUES('tenant-j-a','world-j-a','timeline-j-a','partition-sibling','space-sibling');
      INSERT INTO clockgrove.streams(tenant_id,world_id,timeline_id,partition_id,space_id,stream_id)
        VALUES('tenant-j-a','world-j-a','timeline-j-a','partition-sibling','space-sibling','stream-sibling')`);
    const sibling = journalRequest("a", "sibling", "public_scene", ["public_scene"]);
    sibling.route = {
      partitionId: "partition-sibling",
      spaceId: "space-sibling",
      streamId: "stream-sibling",
    };
    sibling.events = sibling.events.map((event) => ({ ...event, ...sibling.route }));
    const request = sibling as unknown as JournalExecuteRequest;
    await new PostgreSqlJournal(clients[0]!).execute(request);
    const replay = await replayJournal(
      new PostgreSqlJournalEventReader(clients[0]!, request.authorization),
      request.command.target,
      [] as string[],
      (ids, event) => [...ids, `${event.commandId}/${event.partitionSequence}`],
    );
    expect(replay.state).toEqual(["command-before/1", "command-after/2", "command-sibling/1"]);
    expect(replay.lastJournalPosition).toBe(BigInt(interleaved.position) + 1n);
  } finally {
    await close();
  }
});

it("returns the original stored command result for a pre-versioned receipt", async () => {
  const { clients, truth, close } = await openJournalDatabase(1);
  try {
    const request = journalRequest("a", "after", "public_scene", ["public_scene"]);
    const old = await readFile(
      new URL(
        "../../../packages/contracts/test/fixtures/legacy-journal-result.json",
        import.meta.url,
      ),
      "utf8",
    );
    const command = Buffer.from(request.commandBytes).toString("hex");
    await truth(`INSERT INTO clockgrove.command_receipts
      (tenant_id,command_id,request_hash,command_bytes,target_address,status,committed_at,provenance,result,canonical_event_ids)
      VALUES ('tenant-j-a','command-after','sha256:' || encode(sha256(decode('${command}', 'hex')),'hex'),
        decode('${command}','hex'),'${JSON.stringify(request.command.target)}','committed',now(),'legacy-wave0',
        $old$${old}$old$::jsonb, ARRAY['event-after-j-a'])`);
    const legacyResult = () =>
      truth(
        "SELECT encode(convert_to(result::text,'UTF8'),'hex') FROM clockgrove.command_receipts WHERE command_id='command-after'",
      );
    const before = await legacyResult();
    const actual = await run(new PostgreSqlJournal(clients[0]!), request);
    expect(
      JSON.parse(
        JSON.stringify(actual, (_key, value) =>
          typeof value === "bigint" ? value.toString() : value,
        ),
      ),
    ).toEqual(JSON.parse(old));
    expect(await legacyResult()).toBe(before);
    expect(await truth("SELECT count(*) FROM clockgrove.events")).toBe("0");
  } finally {
    await close();
  }
});
