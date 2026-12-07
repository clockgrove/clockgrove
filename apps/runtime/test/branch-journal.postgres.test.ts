import { PostgreSqlJournal, withClientTransaction } from "@clockgrove/persistence";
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
