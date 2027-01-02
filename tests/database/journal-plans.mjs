import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import {
  applyMigrations,
  applySqlFile,
  psql,
  psqlQuery,
  withDisposableDatabase,
} from "../../scripts/database/lib.mjs";

const context = `BEGIN;
SET LOCAL ROLE clockgrove_runtime;
SET LOCAL row_security = on;
SET LOCAL app.tenant_id = 'tenant-a';
SET LOCAL app.principal_id = 'principal-a';
SET LOCAL app.privacy_ceiling = '{"version":1,"allowedCategories":["public_scene"]}';
SET LOCAL plan_cache_mode = force_generic_plan;
DO $$ BEGIN
  ASSERT current_user = 'clockgrove_runtime';
  ASSERT current_setting('row_security') = 'on';
  ASSERT clockgrove.runtime_tenant_id() = 'tenant-a';
END $$;`;

function nodes(plan) {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

function lookup(body, expression, name) {
  const match = body.match(expression);
  assert(match, `${name}: production lookup could not be located`);
  return match[0];
}

export async function assertJournalPlans(tools, environment) {
  const body = async (name) =>
    psqlQuery(
      tools,
      environment,
      `SELECT prosrc FROM pg_proc
      WHERE oid = 'clockgrove.${name}'::regproc`,
    );
  const append = await body("append_command");
  const begin = await body("begin_command");
  const dispatch = await body("claim_dispatches");
  const collision = lookup(
    append,
    /^ {2}SELECT proposed\.[^\n]* INTO colliding[\s\S]*?CROSS JOIN LATERAL[\s\S]*?LIMIT 1;/mu,
    "append_command collision probe",
  ).replace(/ INTO colliding/u, "");
  const heads = lookup(
    begin,
    /SELECT stream_head\.current_sequence[\s\S]*?stream_head\.stream_id = v_primary_stream;/u,
    "begin_command partition head read",
  ).replace(/\s+INTO actual_stream, actual_partition, actual_epoch/u, "");
  const due = lookup(
    dispatch,
    /SELECT candidate\.tenant_id[\s\S]*?FOR UPDATE OF candidate SKIP LOCKED/u,
    "dispatch claim",
  );

  const explain = async (name, sql, parameters, arguments_) => {
    const query = sql.replace(
      /\bv_\w+\b|\bp_request\b|\bclaim_channel\b|\bclaim_limit\b/gu,
      (variable) => {
        const index = parameters.indexOf(variable);
        assert(index >= 0, `${name}: unbound production variable ${variable}`);
        return `$${index + 1}`;
      },
    );
    const output = await psqlQuery(
      tools,
      environment,
      `${context}\nPREPARE critical_lookup(${arguments_.map((value) => value.match(/::(\w+(?:\[\])?)$/u)[1]).join(", ")}) AS ${query.replace(/;$/u, "")};
       EXPLAIN (FORMAT JSON) EXECUTE critical_lookup(${arguments_.join(", ")}); ROLLBACK;`,
      { viaStdin: true },
    );
    const start = output.indexOf("[\n");
    assert(start >= 0, `${name}: no JSON plan: ${output}`);
    return JSON.parse(output.slice(start, output.lastIndexOf("]") + 1))[0].Plan;
  };
  const check = (name, plan, alias, type, index, conditions) => {
    const scan = nodes(plan).find((node) => node.Alias === alias);
    const diagnostic = `${name}: expected ${type} using ${index} with ${conditions.join(" and ")}; got ${JSON.stringify(plan, null, 2)}`;
    assert.equal(scan?.["Node Type"], type, diagnostic);
    assert.equal(scan?.["Index Name"], index, diagnostic);
    for (const condition of conditions) {
      assert.match(scan["Index Cond"] ?? "", condition, diagnostic);
    }
  };
  const collisionPlan = await explain(
    "append_command collision probe",
    collision,
    ["v_event_ids", "v_tenant", "p_request"],
    [
      "ARRAY['missing-event']::text[]",
      "'tenant-a'::text",
      '\'{"events":[{"eventId":"missing-event"}]}\'::jsonb',
    ],
  );
  check("append_command collision probe", collisionPlan, "existing", "Index Scan", "events_pkey", [
    /tenant_id = \$2/u,
    /event_id = proposed\.event_id/u,
  ]);
  const dispatchPlan = await explain(
    "dispatch claim",
    // The SECURITY DEFINER claim owns UPDATE; runtime can explain its read-side lookup
    // but cannot request row locks directly. Keep every predicate, ordering and limit.
    due.replace(/FOR UPDATE OF candidate SKIP LOCKED$/u, ""),
    ["claim_channel", "claim_limit"],
    ["'world-reactions'::text", "1::integer"],
  );
  check("dispatch claim", dispatchPlan, "candidate", "Index Scan", "event_dispatches_pending_idx", [
    /channel = \$1/u,
    /status = ANY/u,
    /next_attempt_at <= statement_timestamp\(\)/u,
  ]);
  const headPlan = await explain(
    "begin_command partition head read",
    heads,
    [
      "v_tenant",
      "v_world",
      "v_timeline",
      "v_primary_partition",
      "v_primary_space",
      "v_primary_stream",
    ],
    [
      "'tenant-a'::text",
      "'world-a'::text",
      "'timeline-a'::text",
      "'partition-a'::text",
      "'space-a'::text",
      "'stream-a'::text",
    ],
  );
  check(
    "begin_command partition head read",
    headPlan,
    "partition_head",
    "Index Scan",
    "timeline_partitions_pkey",
    [/tenant_id = \$1/u, /timeline_id = \$3/u, /partition_id = \$4/u],
  );
  console.log("journal critical lookup plans passed");
}

export async function testJournalPlans() {
  await withDisposableDatabase(async ({ tools, environment }) => {
    await applyMigrations(tools, environment);
    await applySqlFile(tools, environment, "tests/database/seed.sql");
    // A populated history and mostly settled dispatches expose selective probes instead of
    // small-table sequential scans. This is a fixed planning fixture, not a timing threshold.
    await psql(
      tools,
      environment,
      `
      INSERT INTO clockgrove.events (
        tenant_id, event_id, world_id, timeline_id, partition_id, space_id, stream_id,
        stream_sequence, partition_sequence, event_type, schema_version, simulation_time,
        command_id, correlation_id, principal_id, privacy_class, payload_hash,
        attribution, policy_versions, payload, event_bytes)
      SELECT tenant_id, 'plan-event-' || n, world_id, timeline_id, partition_id, space_id,
        stream_id, n + 100, n + 100, event_type, schema_version, simulation_time,
        command_id, correlation_id, principal_id, privacy_class, payload_hash,
        attribution, policy_versions, payload, event_bytes
      FROM clockgrove.events CROSS JOIN generate_series(1, 2048) n
      WHERE event_id = 'event-a-public';
      INSERT INTO clockgrove.event_dispatches (
        tenant_id, world_id, timeline_id, partition_id, space_id, dispatch_id, event_id,
        channel, status, settled_at, privacy_class, payload)
      SELECT tenant_id, world_id, timeline_id, partition_id, space_id, event_id, event_id,
        'world-reactions', CASE WHEN event_id = 'plan-event-1' THEN 'pending' ELSE 'delivered' END,
        CASE WHEN event_id = 'plan-event-1' THEN NULL ELSE statement_timestamp() END,
        privacy_class, payload
      FROM clockgrove.events WHERE event_id LIKE 'plan-event-%';
      INSERT INTO clockgrove.timeline_partitions (
        tenant_id, world_id, timeline_id, partition_id, space_id)
      SELECT 'tenant-a', 'world-a', 'timeline-a', 'plan-partition-' || n, 'plan-space-' || n
      FROM generate_series(1, 2048) n;
      ANALYZE clockgrove.journal_events;
      ANALYZE clockgrove.event_dispatches;
      ANALYZE clockgrove.timeline_partitions;
      ANALYZE clockgrove.streams;`,
    );
    await assertJournalPlans(tools, environment);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await testJournalPlans();
}
