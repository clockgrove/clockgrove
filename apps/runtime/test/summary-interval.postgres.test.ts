import {
  type PostgreSqlClient,
  PostgreSqlJournal,
  PostgreSqlSummaryEvents,
} from "@clockgrove/persistence";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FixtureScope,
  fixtureDraft,
  fixtureRequest,
} from "../../../packages/application/test/journal-request-fixture.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, needsOwnDatabaseServer } from "../../../scripts/database/lib.mjs";
import { connect, holdCluster, truthOf } from "./world-fixture.js";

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
    fixtureRequest(s, `command-${id}`, [fixtureDraft(s, id, { type: "RuntimeNoOpAccepted" })]);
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
    release();
    await pending;
    const page = await summary.read(authorization, worldId, timelineId);
    expect(page.map((row) => row.event.eventId)).toEqual(["late-low", "early-high"]);
    expect(await summary.read(authorization, worldId, timelineId, page[1]!.checkpoint)).toEqual([]);
    const sql = truthOf(cluster.fixture);
    await sql(
      "UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp() WHERE space_id='space-b'",
    );
    expect(
      (await summary.read(authorization, worldId, timelineId)).map((row) => row.event.eventId),
    ).toEqual(["late-low"]);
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
