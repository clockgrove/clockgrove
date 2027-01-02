import assert from "node:assert/strict";

// Durable cognition and its materializations (db/schema/07_actors.sql and 08_cognition.sql).
// Episodes are EpisodeRecorded cognitive events, not a separate table.
const tables = [
  "events",
  "cognitive_events",
  "actor_beliefs",
  "actor_relationships",
  "partition_cognition",
  "snapshot_cognition",
  "perception_cursors",
  "decision_cognition_reads",
  "decision_utility_inputs",
  "cognitive_search",
  "actor_documents",
  "actor_document_versions",
  "actor_policy_bindings",
  "compiled_policy_artifacts",
  "actor_policy_retirements",
  "consolidation_jobs",
  "consolidation_wake_inputs",
];
// These tables have additional participant, source-availability or lifecycle restrictions.
const restricted = new Set([
  "cognitive_search",
  "actor_documents",
  "actor_document_versions",
  "consolidation_jobs",
  "consolidation_wake_inputs",
]);
const literal = (value) => `'${value.replaceAll("'", "''")}'`;

/** Attacks the existing scenario rows; it neither creates cognition nor imports a golden. */
export async function assertScenarioPrivacy(sql, scope, principalId, requireCognition = false) {
  const tenant = literal(scope.tenantId);
  const timeline = literal(scope.timelineId);
  const world = literal(scope.worldId);
  const observerId = "scenario-privacy-observer";
  const where = `r.tenant_id=${tenant} AND r.timeline_id=${timeline}
    AND EXISTS (SELECT 1 FROM clockgrove.timelines t WHERE t.tenant_id=r.tenant_id
      AND t.timeline_id=r.timeline_id AND t.world_id=${world})`;
  const entry = (table, category) => {
    // Snapshot scope comes from its parent; compiled artifacts are shared across world timelines.
    const scoped =
      table === "snapshot_cognition"
        ? `r.tenant_id=${tenant} AND EXISTS (SELECT 1 FROM clockgrove.snapshots s
          WHERE s.tenant_id=r.tenant_id AND s.snapshot_id=r.snapshot_id
            AND s.world_id=${world} AND s.timeline_id=${timeline})`
        : table === "compiled_policy_artifacts"
          ? `r.tenant_id=${tenant} AND r.world_id=${world}`
          : where;
    // Wake inputs and utility inputs are intrinsically private and have no privacy_class column.
    const privacy = ["decision_utility_inputs", "consolidation_wake_inputs"].includes(table)
      ? "true"
      : `r.privacy_class=${literal(category)}`;
    const filter = `${scoped} AND ${privacy}`;
    return `SELECT ${literal(table)} AS name, jsonb_build_object('count',count(*),
      'digest',md5(coalesce(string_agg(md5(to_jsonb(r)::text),'' ORDER BY md5(to_jsonb(r)::text)),''))) AS value
      FROM clockgrove.${table} r WHERE ${filter}`;
  };
  const inventory = `SELECT jsonb_build_object('private',
    (SELECT jsonb_object_agg(name,value) FROM (${tables.map((table) => entry(table, "private_cognition")).join(" UNION ALL ")}) entries),
    'public',(SELECT value FROM (${entry("events", "public_scene")}) visible))`;
  const read = async (categories, observer = false) => {
    // A scene observer is not a participant in the actors' conversation/memory paths.
    // These authority fixtures exist only in this transaction and cannot alter scenario history.
    // A private reader's memberships admit its ceiling: private rows follow the actor's space (issue 1236).
    const fixture = !observer
      ? categories === null
        ? ""
        : `UPDATE clockgrove.world_memberships SET privacy_ceiling=${literal(JSON.stringify({ version: 1, allowedCategories: categories }))}
        WHERE tenant_id=${tenant} AND world_id=${world} AND principal_id=${literal(principalId)};`
      : `
      INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES (${tenant},${literal(observerId)});
      INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,${literal(observerId)},${literal(observerId)},${literal(observerId)},
        ARRAY['world-member'],ARRAY['runtime:world-observe'],
        '{"version":1,"allowedCategories":["public_scene"]}'::jsonb,statement_timestamp()
      FROM clockgrove.world_memberships WHERE tenant_id=${tenant} AND world_id=${world}
        AND timeline_id=${timeline} AND principal_id=${literal(principalId)} AND revoked_at IS NULL LIMIT 1;
      DO $observer$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM clockgrove.world_memberships WHERE tenant_id=${tenant}
          AND world_id=${world} AND timeline_id=${timeline} AND principal_id=${literal(observerId)})
        THEN RAISE EXCEPTION 'scenario observer membership missing'; END IF;
      END $observer$;`;
    const context =
      categories === null
        ? ""
        : `SET LOCAL ROLE clockgrove_runtime;
      DO $context$ BEGIN
        PERFORM set_config('app.tenant_id',${literal(scope.tenantId)},true);
        PERFORM set_config('app.principal_id',${literal(observer ? observerId : principalId)},true);
        PERFORM set_config('app.privacy_ceiling',${literal(JSON.stringify({ version: 1, allowedCategories: categories }))},true);
      END $context$;`;
    const lines = (await sql(`BEGIN; ${fixture} ${context} ${inventory}; ROLLBACK;`))
      .trim()
      .split("\n")
      .filter((line) => line.startsWith("{"));
    assert.equal(lines.length, 1, "one exact privacy inventory must be returned");
    return JSON.parse(lines[0]);
  };
  const baseline = await read(null);
  assert.deepEqual(Object.keys(baseline.private).sort(), [...tables].sort());
  assert.ok(baseline.public.count > 0, "scenario must have a public journal positive control");
  if (requireCognition)
    assert.ok(baseline.private.cognitive_events.count > 0, "private cognition positive control");
  const privileged = await read([
    "public_scene",
    "private_cognition",
    "conversation",
    "operator_evidence",
    "credential",
  ]);
  assert.deepEqual(privileged.public, baseline.public);
  for (const table of tables)
    if (!restricted.has(table))
      assert.deepEqual(
        privileged.private[table],
        baseline.private[table],
        `${table}: authorized reader must see exact stored rows`,
      );
  for (const categories of [["public_scene"], []]) {
    const observer = await read(categories, true);
    for (const table of tables)
      assert.equal(
        observer.private[table].count,
        0,
        `${table}: observer without private ceiling saw cognition`,
      );
    assert.deepEqual(
      observer.public,
      categories.length
        ? baseline.public
        : { count: 0, digest: "d41d8cd98f00b204e9800998ecf8427e" },
    );
  }
}
