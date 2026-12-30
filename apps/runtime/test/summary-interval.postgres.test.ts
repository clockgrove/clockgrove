// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: World-wide summary interval waits for older transactions before advancing its
//   checkpoint.
import { decodeForkRequest, executeWorldCommand } from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { simulationTimeMs } from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlFeedCursors,
  PostgreSqlJournal,
  PostgreSqlSummaryEvents,
  PostgreSqlTimelineForks,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FixtureScope,
  fixtureDraft,
  fixtureRequest,
} from "../../../packages/application/test/journal-request-fixture.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, needsOwnDatabaseServer } from "../../../scripts/database/lib.mjs";
import { sceneHistory } from "../src/scene-perception-history.js";
import { testPlayerCaller } from "./trusted-context.js";
import {
  advanceCommand,
  commandRequest,
  connect,
  holdCluster,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

needsOwnDatabaseServer("it holds a journal writer open while another commits");
const BASE = { tenantId: "tenant-c", principalId: "principal-c", worldId: "world-c" };
const scope = (space: string): FixtureScope => ({
  ...BASE,
  timelineId: "timeline-c",
  partitionId: `partition-${space}`,
  spaceId: `space-${space}`,
  streamId: `stream-${space}`,
});
const [A, B] = [scope("a"), scope("b")];
let cluster: Awaited<ReturnType<typeof holdCluster>>;
beforeAll(async () => {
  cluster = await holdCluster(async (fixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    // A second tenant reuses every ID of the first: IDs are unique per tenant only (0003).
    for (const tenant of [BASE.tenantId])
      await truthOf(fixture)(`
        INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('${tenant}', '${tenant}');
        INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('${tenant}', 'principal-c');
        INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('${tenant}', 'world-c', 'ready');
        INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('${tenant}', 'world-c', 'timeline-c');
        INSERT INTO clockgrove.timeline_partitions (tenant_id, world_id, timeline_id, partition_id, space_id)
          SELECT '${tenant}', 'world-c', 'timeline-c', 'partition-' || s, 'space-' || s FROM unnest(ARRAY['a','b']) s;
        INSERT INTO clockgrove.streams (tenant_id, world_id, timeline_id, partition_id, space_id, stream_id)
          SELECT '${tenant}', 'world-c', 'timeline-c', 'partition-' || s, 'space-' || s, 'stream-' || s FROM unnest(ARRAY['a','b']) s;
        INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
          membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
          SELECT '${tenant}', 'world-c', 'timeline-c', 'space-' || s, 'principal-c', 'membership-' || s, 'persona-c',
          ARRAY['member'], ARRAY['runtime:world-command','runtime:world-observe'],
          '{"version":1,"allowedCategories":["public_scene","conversation"]}', statement_timestamp() FROM unnest(ARRAY['a','b']) s;
        INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
          SELECT '${tenant}', 'session-' || a, 'principal-c', 'persona-c' FROM unnest(ARRAY['keeper','warden']) a;
        INSERT INTO clockgrove.conversation_sessions (tenant_id, session_id, world_id, timeline_id,
          partition_id, space_id, actor_id, voice_mode)
          SELECT '${tenant}', 'session-' || a, 'world-c', 'timeline-c', 'partition-a', 'space-a', a, 'cognitive'
          FROM unnest(ARRAY['keeper','warden']) a`);
  });
}, 60_000);
afterAll(() => cluster?.close());

it("reads a real physical fork and advances its cursor independently under pinned and current authority", async () => {
  const fixture = cluster.fixture;
  const world = await testWorld("fixture/reference");
  const p = await provisionTestWorld(fixture, world, "principal-summary-branch");
  const { target, route } = p.partition;
  const sql = truthOf(fixture);
  await sql(`INSERT INTO clockgrove.world_memberships
    (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    VALUES ('${target.tenantId}','${target.worldId}','${target.timelineId}','${route.spaceId}','${p.authorization.principalId}',
      'summary-branch-member','summary-branch-persona','{}',ARRAY['runtime:world-author','runtime:world-inspect','runtime:world-observe','runtime:world-command'],
      '{"version":1,"allowedCategories":["public_scene","private_cognition"]}',statement_timestamp())`);
  const author = constructTrustedExecutionContext({
    ...testPlayerCaller,
    ...target,
    spaceId: route.spaceId,
    version: 1,
    principalId: p.authorization.principalId,
    worldMembershipId: "summary-branch-member",
    personaId: "summary-branch-persona",
    roles: [],
    grants: [
      "runtime:world-author",
      "runtime:world-inspect",
      "runtime:world-observe",
      "runtime:world-command",
    ],
    privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
    correlationId: "summary-branch",
    requestId: "summary-branch",
    codeVersion: "test",
    protocolVersion: 1,
  });
  await withClient(fixture.environment, async (client) => {
    const artifacts = new PostgreSqlArtifactStore(client);
    const fork = await new PostgreSqlTimelineForks(client, { artifacts }).fork(
      author,
      decodeForkRequest({
        version: 1,
        forkRequestId: "summary-branch",
        tenantId: target.tenantId,
        worldId: target.worldId,
        parentTimelineId: target.timelineId,
      }),
    );
    const timelineId = fork.branchTimelineId;
    await new PostgreSqlBranchTimelines(client, { artifacts, decodeResource }).materialize(
      constructTrustedExecutionContext({ ...author, timelineId }),
      { ...target, timelineId, partitionId: route.partitionId },
    );
    const command = advanceCommand(world, "summary-branch-weather", 0n, null);
    expect(
      (
        await executeWorldCommand(
          commandRequest(
            { ...p, partition: { ...p.partition, target: { ...target, timelineId } } },
            {
              ...command,
              target: { ...command.target, timelineId },
              type: "world.weather.set",
              payload: { schemaVersion: 2, rainIntensity: 1000 },
            },
          ),
          { journal: new PostgreSqlWorldCommandJournal(client), behavior: p.behavior },
        )
      ).outcome,
    ).toBe("committed");
    expect(
      await sql(
        `SELECT count(*) FROM clockgrove.world_memberships WHERE timeline_id='${timelineId}'`,
      ),
    ).toBe("0");
    const summary = new PostgreSqlSummaryEvents(client);
    const cursors = new PostgreSqlFeedCursors(client);
    const page = await summary.read(p.authorization, target.worldId, timelineId);
    expect(
      page.filter((row) => row.event.type === "weather.changed").map((row) => row.event.eventId),
    ).toEqual(["summary-branch-weather:event:0"]);
    const head = page.at(-1)!;
    const history = sceneHistory(
      client,
      p.authorization,
      { ...target, ...route, timelineId },
      fork.manifest.pack.contentHash,
      BigInt(fork.manifest.partitionHeads[0]!.headSequence),
      head.event.partitionSequence,
      { artifacts, describe: false, cues: [] },
    );
    expect((await history.next()).value).toMatchObject({
      event: { eventId: "summary-branch-weather:event:0", timelineId },
      kernelEvent: { type: "weather.changed" },
    });
    expect(await summary.head(p.authorization, target.worldId, timelineId)).toEqual(
      head.checkpoint,
    );
    expect(await summary.head(p.authorization, target.worldId, timelineId)).toEqual(
      head.checkpoint,
    );
    expect(await cursors.readCheckpoint(p.authorization, target.worldId, timelineId)).toEqual({
      transactionId: 0n,
      journalPosition: 0n,
      simulationTime: world.birth.state.simulationTime,
    });
    await withClient(fixture.environment, async (concurrent) => {
      const duplicate = await Promise.allSettled([
        cursors.advanceCheckpoint(
          p.authorization,
          target.worldId,
          timelineId,
          head.checkpoint,
          head.event.simulationTime,
        ),
        new PostgreSqlFeedCursors(concurrent).advanceCheckpoint(
          p.authorization,
          target.worldId,
          timelineId,
          head.checkpoint,
          head.event.simulationTime,
        ),
      ]);
      expect(duplicate.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    });
    expect(await cursors.readCheckpoint(p.authorization, target.worldId, timelineId)).toEqual({
      ...head.checkpoint,
      simulationTime: head.event.simulationTime,
    });
    expect(
      await cursors.readCheckpoint(p.authorization, target.worldId, target.timelineId),
    ).toEqual({
      transactionId: 0n,
      journalPosition: 0n,
      simulationTime: world.birth.state.simulationTime,
    });
    expect(
      await summary.read(p.authorization, target.worldId, timelineId, head.checkpoint),
    ).toEqual([]);
    await sql(
      `UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-observe') WHERE membership_id='summary-branch-member'`,
    );
    expect(await summary.read(p.authorization, target.worldId, timelineId)).toEqual([]);
    expect(await summary.head(p.authorization, target.worldId, timelineId)).toBeNull();
    expect(await summary.head(p.authorization, target.worldId, timelineId)).toBeNull();
    expect(await cursors.readCheckpoint(p.authorization, target.worldId, timelineId)).toEqual({
      transactionId: 0n,
      journalPosition: 0n,
      simulationTime: 0n,
    });
    await expect(
      cursors.advanceCheckpoint(
        p.authorization,
        target.worldId,
        timelineId,
        head.checkpoint,
        head.event.simulationTime,
      ),
    ).rejects.toThrow();
  });
});

it("pages a settled world interval without skipping a lower position committed late", async () => {
  const clients = [
    connect(cluster.fixture.environment),
    connect(cluster.fixture.environment),
    connect(cluster.fixture.environment),
  ];
  const [low, high, reader] = clients as [
    ReturnType<typeof connect>,
    ReturnType<typeof connect>,
    ReturnType<typeof connect>,
  ];
  let release!: () => void;
  let ready!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const drawn = new Promise<void>((r) => (ready = r));
  const request = (s: FixtureScope, id: string) =>
    fixtureRequest(s, `command-${id}`, [
      fixtureDraft(s, id, {
        type: "RuntimeNoOpAccepted",
        simulationTime: simulationTimeMs(s.spaceId === "space-a" ? 120n : 60n),
      }),
    ]);
  const lowRequest = request(A, "late-low");
  const summary = new PostgreSqlSummaryEvents(reader);
  const authorization = lowRequest.authorization;
  const worldId = lowRequest.command.target.worldId;
  const timelineId = lowRequest.command.target.timelineId;
  const proxy: PostgreSqlClient = {
    query: async (text, values) => {
      if (text === "COMMIT") {
        ready();
        await held;
      }
      return low.query(text, values);
    },
  };
  const pending = new PostgreSqlJournal(proxy).execute(lowRequest);
  try {
    await drawn;
    await new PostgreSqlJournal(high).execute(request(B, "early-high"));
    expect(await summary.read(authorization, worldId, timelineId)).toEqual([]);
    expect(
      await summary.checkpointForEvent(authorization, worldId, timelineId, "early-high"),
    ).toBeNull();
    release();
    await pending;
    const page = await summary.read(authorization, worldId, timelineId);
    expect(page.map((row) => row.event.eventId)).toEqual(["late-low", "early-high"]);
    expect(await summary.read(authorization, worldId, timelineId, page[1]!.checkpoint)).toEqual([]);
    const sql = truthOf(cluster.fixture);
    const cursors = new PostgreSqlFeedCursors(reader);
    expect(
      await cursors.advance(
        authorization,
        worldId,
        timelineId,
        page[0]!.checkpoint.journalPosition,
      ),
    ).toBe(page[0]!.checkpoint.journalPosition);
    const canonical = (
      await sql(
        "SELECT transaction_id::text || ':' || journal_position::text FROM clockgrove.events WHERE event_id='late-low'",
      )
    )
      .split(":")
      .map(BigInt);
    expect(await cursors.readCheckpoint(authorization, worldId, timelineId)).toEqual({
      transactionId: canonical[0],
      journalPosition: canonical[1],
      simulationTime: 120n,
    });
    expect(canonical[0]! > 0n).toBe(true);
    await cursors.advance(authorization, worldId, timelineId, page[1]!.checkpoint.journalPosition);
    await cursors.advance(authorization, worldId, timelineId, page[0]!.checkpoint.journalPosition);
    expect(await cursors.readCheckpoint(authorization, worldId, timelineId)).toEqual({
      ...page[1]!.checkpoint,
      simulationTime: 120n,
    });
    expect(
      await summary.checkpointForEvent(authorization, worldId, timelineId, "early-high"),
    ).toEqual({
      ...page[1]!.checkpoint,
      simulationTime: 60n,
      spaceId: "space-b",
    });
    expect(
      await summary.checkpointForEvent(authorization, worldId, timelineId, "unknown-summary-event"),
    ).toBeNull();
    await sql(
      "UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp() WHERE space_id='space-b'",
    );
    expect(
      (await summary.read(authorization, worldId, timelineId)).map((row) => row.event.eventId),
    ).toEqual(["late-low"]);
    expect(
      await summary.checkpointForEvent(authorization, worldId, timelineId, "early-high"),
    ).toBeNull();
    await expect(
      cursors.advance(authorization, worldId, timelineId, page[1]!.checkpoint.journalPosition),
    ).rejects.toThrow("summary checkpoint unavailable");
    expect(await summary.head(authorization, worldId, timelineId)).toEqual(page[0]!.checkpoint);
    await sql("UPDATE clockgrove.world_memberships SET revoked_at=NULL WHERE space_id='space-b'");
    expect(await summary.head(authorization, worldId, timelineId)).toEqual(page[1]!.checkpoint);
    await sql(
      `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":[]}' WHERE space_id='space-b'`,
    );
    expect(
      (await summary.read(authorization, worldId, timelineId)).map((row) => row.event.eventId),
    ).toEqual(["late-low"]);
    expect(await summary.head(authorization, worldId, timelineId)).toEqual(page[0]!.checkpoint);
    await sql(`UPDATE clockgrove.world_memberships
      SET privacy_ceiling='{"version":1,"allowedCategories":[]}'`);
    expect(await summary.read(authorization, worldId, timelineId)).toEqual([]);
    await sql(`UPDATE clockgrove.world_memberships
      SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}'`);
    expect(
      (await summary.read(authorization, worldId, timelineId)).map((row) => row.event.eventId),
    ).toEqual(["late-low", "early-high"]);
    await sql("UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()");
    expect(await summary.read(authorization, worldId, timelineId)).toEqual([]);
    await sql(
      "UPDATE clockgrove.world_memberships SET revoked_at=NULL, grants=ARRAY['runtime:world-command']",
    );
    expect(await summary.read(authorization, worldId, timelineId)).toEqual([]);
    await sql(
      "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-command','runtime:world-observe'], committed_at=statement_timestamp()+interval '1 day'",
    );
    expect(await summary.read(authorization, worldId, timelineId)).toEqual([]);
    await sql("UPDATE clockgrove.world_memberships SET committed_at=statement_timestamp()");
    expect(
      (await summary.read(authorization, worldId, timelineId)).map((row) => row.event.eventId),
    ).toEqual(["late-low", "early-high"]);
  } finally {
    release();
    await pending;
    await Promise.all(clients.map((c) => c.close()));
  }
});

it("bounds journal ranges by authorized spaces before reading or selecting a head", async () => {
  const sql = truthOf(cluster.fixture);
  await withClient(cluster.fixture.environment, async (client) => {
    const visible = fixtureRequest(A, "command-range-visible", [
      fixtureDraft(A, "range-visible", { type: "RuntimeNoOpAccepted" }),
    ]);
    await new PostgreSqlJournal(client).execute(visible);
    // More hidden events than the public page bound must contribute no journal-range work.
    await new PostgreSqlJournal(client).execute(
      fixtureRequest(
        B,
        "command-range-hidden",
        Array.from({ length: 120 }, (_, index) =>
          fixtureDraft(B, `range-hidden-${index}`, {
            type: "RuntimeNoOpAccepted",
          }),
        ),
      ),
    );
    await sql(
      "UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp() WHERE space_id='space-b'",
    );
    // Collect real selectivity statistics for the freshly seeded range-plan fixture.
    await sql("ANALYZE clockgrove.journal_events");
    try {
      const eventPlans: Record<string, unknown>[] = [];
      const instrumented: PostgreSqlClient = {
        query: async (text, values) => {
          if (text.startsWith("WITH scopes AS MATERIALIZED")) {
            // Exercise the indexed range path even when the fixture fits in a few heap pages.
            await client.query("SET LOCAL enable_seqscan=off");
            const explained = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values);
            const collect = (node: Record<string, unknown>) => {
              if (node["Relation Name"] === "journal_events") eventPlans.push(node);
              for (const child of (node.Plans ?? []) as Record<string, unknown>[]) collect(child);
            };
            collect(
              (explained.rows[0] as { "QUERY PLAN": [{ Plan: Record<string, unknown> }] })[
                "QUERY PLAN"
              ][0].Plan,
            );
          }
          return client.query(text, values);
        },
      };
      const summary = new PostgreSqlSummaryEvents(instrumented);
      const {
        authorization,
        command: {
          target: { worldId, timelineId },
        },
      } = visible;
      const checkpoint = await summary.checkpointForEvent(
        authorization,
        worldId,
        timelineId,
        "range-visible",
      );
      expect(checkpoint?.spaceId).toBe("space-a");
      const earlier = await summary.checkpointForEvent(
        authorization,
        worldId,
        timelineId,
        "early-high",
      );
      expect(earlier).toBeNull();
      const page = await summary.read(authorization, worldId, timelineId, {
        transactionId: checkpoint!.transactionId,
        journalPosition: checkpoint!.journalPosition - 1n,
      });
      expect(page.map((row) => row.event.eventId)).toEqual(["range-visible"]);
      expect(await summary.head(authorization, worldId, timelineId)).toEqual(page[0]!.checkpoint);
      expect(eventPlans).toHaveLength(2);
      for (const plan of eventPlans) {
        const index = plan["Index Name"]
          ? plan
          : ((plan.Plans ?? []) as Record<string, unknown>[]).find((node) => node["Index Name"]);
        expect(index?.["Index Name"], JSON.stringify(plan)).toBe("events_summary_space_commit_idx");
        expect(index?.["Index Cond"]).toContain("space_id = scopes.space_id");
        expect(plan["Actual Loops"]).toBe(1);
        expect(plan["Actual Rows"]).toBe(1);
        expect(plan["Rows Removed by Filter"] ?? 0).toBe(0);
      }
    } finally {
      await sql("UPDATE clockgrove.world_memberships SET revoked_at=NULL WHERE space_id='space-b'");
    }
  });
});
