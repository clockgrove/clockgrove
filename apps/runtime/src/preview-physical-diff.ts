import {
  BranchRefusedError,
  canonicalBytes,
  decodeCanonicalNode,
  type ForkManifest,
  shownWithout,
} from "@clockgrove/application";
import {
  type ComparedPhysicalPage,
  type PhysicalDifference,
  type PhysicalRecordKind,
  PREVIEW_PHYSICAL_LIMITS,
  type PreviewDecisionComparisonRequest,
  type PublicPhysicalValue,
} from "@clockgrove/contracts";
import type { AuthoredRuleChange, RuleDefinition, WorldState } from "@clockgrove/domain";
import { sha256Hex } from "@clockgrove/kernel";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";

type PublicRecord = { kind: PhysicalRecordKind; id: string; value: PublicPhysicalValue };
type PhysicalInput = Extract<PreviewDecisionComparisonRequest, { section: "physical-diff" }>;
const digest = (value: unknown) => sha256Hex(canonicalBytes(value));
const key = ({ kind, id }: Pick<PublicRecord, "kind" | "id">) => JSON.stringify([kind, id]);

/** Both sides share this installed rule registry, pinned by the verified parent cut. */
export async function pinnedPhysicalRules(db: PostgreSqlClient, manifest: ForkManifest) {
  const { packId, packVersion, contentHash } = manifest.pack;
  const cap = PREVIEW_PHYSICAL_LIMITS;
  const result = await db.query(
    `WITH resources AS MATERIALIZED (
       SELECT resource_id,path,content FROM clockgrove_birth.pack_installations
       JOIN clockgrove_birth.pack_artifact_resources USING (tenant_id,pack_id,pack_version)
       WHERE tenant_id=$1 AND world_id=$2 AND pack_id=$3 AND pack_version=$4 AND content_hash=$5
         AND resource_kind='rules' LIMIT $6
     ) SELECT resource_id,path,CASE WHEN count(*) OVER ()<$6 AND sum(octet_length(content)) OVER ()<=$7 THEN content END AS content FROM resources`,
    [
      manifest.tenantId,
      manifest.worldId,
      packId,
      packVersion,
      contentHash,
      cap.records + 1,
      cap.bytes,
    ],
  );
  return (result.rows as { resource_id: string; path: string; content: Uint8Array | null }[]).map(
    (row) => {
      if (!row.content) throw new BranchRefusedError("compare_too_large");
      const rule = decodeResource(row.content, row.path) as RuleDefinition;
      if (rule.id !== row.resource_id) throw new BranchRefusedError("branch_base_mismatch");
      return rule;
    },
  );
}

/** Read each authored rule as of the common parent cut followed by this arm's confirmed suffix. */
async function publicRules(
  db: PostgreSqlClient,
  manifest: ForkManifest,
  head: ForkManifest["partitionHeads"][number],
  end: string,
) {
  const cap = PREVIEW_PHYSICAL_LIMITS;
  const result = await db.query(
    `WITH source AS MATERIALIZED (
      SELECT payload->>'ruleId' AS id,payload->'kernelEvent' AS event,timeline_id,partition_sequence
      FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND partition_id=$3 AND space_id=$4
        AND event_type='rule.authored' AND privacy_class='public_scene'
        AND ((timeline_id=$5 AND partition_sequence<=$6) OR (timeline_id=$7 AND partition_sequence>$6 AND partition_sequence<=$8))
      LIMIT $9
    ), latest AS (
      SELECT DISTINCT ON (id) id,event FROM source ORDER BY id,(timeline_id=$7) DESC,partition_sequence DESC
    ) SELECT id,CASE WHEN (SELECT count(*) FROM source)<$9 AND sum(octet_length(event::text)) OVER () <= $10 THEN event END AS event FROM latest`,
    [
      manifest.tenantId,
      manifest.worldId,
      head.partitionId,
      head.spaceId,
      manifest.parentTimelineId,
      head.headSequence,
      manifest.branchTimelineId,
      end,
      cap.records + 1,
      cap.bytes,
    ],
  );
  return result.rows as { id: string; event: unknown }[];
}

/** Birth-queue entries are named by the verified fork manifest. Subsequent puts and completions are immutable receipt joins. */
async function publicSchedules(
  db: PostgreSqlClient,
  state: WorldState,
  manifest: ForkManifest,
  head: ForkManifest["partitionHeads"][number],
) {
  const queue = manifest.scheduleHashes.find((q) => q.partitionId === head.partitionId);
  if (!queue) throw new BranchRefusedError("branch_base_mismatch");
  if (queue.origins.length > PREVIEW_PHYSICAL_LIMITS.records)
    throw new BranchRefusedError("compare_too_large");
  const result = await db.query(
    `WITH inherited AS (
      SELECT * FROM jsonb_to_recordset($6::jsonb) AS origin("scheduleId" text,"idempotencyKey" text,"commandId" text)
    )
    SELECT s.schedule_id AS id,s.kind,s.due_at::text AS due,s.priority::text AS priority,s.catch_up_class AS catchup
      FROM clockgrove.partition_schedules s
      LEFT JOIN inherited i ON (s.schedule_id,s.idempotency_key,s.scheduled_by_command_id)=(i."scheduleId",i."idempotencyKey",i."commandId")
      LEFT JOIN clockgrove.command_receipts born ON (born.tenant_id,born.target_address->>'worldId',born.target_address->>'timelineId',born.command_id)=(s.tenant_id,s.world_id,s.timeline_id,s.scheduled_by_command_id)
      LEFT JOIN clockgrove.command_receipts done ON (done.tenant_id,done.target_address->>'worldId',done.target_address->>'timelineId',done.command_id)=(s.tenant_id,s.world_id,s.timeline_id,s.completed_by_command_id)
      WHERE (s.tenant_id,s.world_id,s.timeline_id,s.partition_id,s.space_id)=($1,$2,$3,$4,$5)
        AND s.kind IN ('world.decision','movement.region-dwell')
        AND (i."scheduleId" IS NOT NULL OR (born.status='committed' AND (born.result#>>'{value,revision}')::bigint<=$7))
        AND (s.completed_by_command_id IS NULL OR (done.status='committed' AND (done.result#>>'{value,revision}')::bigint>$7))
      ORDER BY s.schedule_id COLLATE "C" LIMIT $8`,
    [
      manifest.tenantId,
      manifest.worldId,
      manifest.branchTimelineId,
      head.partitionId,
      head.spaceId,
      JSON.stringify(queue.origins),
      state.revision.toString(),
      PREVIEW_PHYSICAL_LIMITS.records + 1,
    ],
  );
  return result.rows as {
    id: string;
    kind: string;
    due: string;
    priority: string;
    catchup: string;
  }[];
}

export async function publicPhysicalRecords(
  db: PostgreSqlClient,
  state: WorldState,
  manifest: ForkManifest,
  head: ForkManifest["partitionHeads"][number],
  end: string,
  installed: readonly RuleDefinition[],
) {
  const records = new Map<string, PublicRecord>();
  const add = (kind: PhysicalRecordKind, id: string, value: PublicPhysicalValue) => {
    const record = { kind, id, value };
    if (records.has(key(record))) throw new BranchRefusedError("branch_base_mismatch");
    if (records.size >= PREVIEW_PHYSICAL_LIMITS.records)
      throw new BranchRefusedError("compare_too_large");
    records.set(key(record), record);
  };
  // Neither side shows a thing a visitor deleted since the fork.
  const { rows: withdrawn } = await db.query(
    `SELECT payload->>'objectId' AS id FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2
      AND event_type='visitor.withdrawn' AND timeline_id IN ($3,$4)
     UNION SELECT clockgrove.forgotten_on_archive($1,$2,$3)`,
    [manifest.tenantId, manifest.worldId, manifest.branchTimelineId, manifest.parentTimelineId],
  );
  const gone = new Set((withdrawn as { id: string }[]).map(({ id }) => id));
  for (const e of shownWithout(state, gone).entities) {
    if (e.lifecycle?.status === "retired") continue;
    add("entity", e.objectId, {
      archetype: e.archetypeId,
      space: e.spaceId,
      location: e.locationId ?? null,
      frame: e.pose.frameId,
      version: e.pose.frameVersion,
      coordinates: e.pose.coordinates.map(String),
    });
    const component = (type: string, physical: unknown, fields: PublicPhysicalValue = {}) => {
      if (physical !== undefined)
        add("component", JSON.stringify([e.objectId, type]), {
          object: e.objectId,
          type,
          definition: digest(physical),
          ...fields,
        });
    };
    component(
      "resource",
      e.resource,
      e.resource ? { kind: e.resource.kind, quantity: String(e.resource.quantity) } : {},
    );
    component("shelter", e.shelter);
    component("weather-protection", e.weatherProtection);
    component("containment", e.containment);
    component("portal", e.portal);
    component("conversation-mode", e.conversationMode);
    for (const [type, id] of Object.entries(e.authoredComponentIds ?? {}))
      add("component", JSON.stringify([e.objectId, "authored", id]), {
        object: e.objectId,
        component: id,
        type: String(type),
      });
  }
  for (const f of state.spatialFrames)
    add("frame", f.frameId, { version: f.version, definition: digest(f) });
  for (const r of state.spatialRegions ?? [])
    add("space", r.regionId, {
      version: r.version,
      frame: r.frameId,
      frameVersion: r.frameVersion,
      shape: r.shape.kind,
      definition: digest(r),
    });
  for (const b of state.assetBindings ?? [])
    add("asset-binding", b.bindingId, { asset: b.assetId, subject: b.subjectId });
  const overrides = new Map<string, RuleDefinition | null>();
  for (const row of await publicRules(db, manifest, head, end)) {
    if (!row.event) throw new BranchRefusedError("compare_too_large");
    const { payload } = decodeCanonicalNode(row.event) as { payload: AuthoredRuleChange };
    if (payload.ruleId !== row.id) throw new BranchRefusedError("branch_base_mismatch");
    overrides.set(row.id, payload.rule);
  }
  // The ordinary evaluator retains every installed version until an authored override replaces that ID.
  const rules = [
    ...installed.filter((rule) => !overrides.has(rule.id)),
    ...[...overrides.values()].filter((rule) => rule !== null),
  ];
  for (const rule of rules) {
    const id = `${rule.id}@${rule.version}`;
    add("rule", id, { ruleId: rule.id, version: rule.version, definition: digest(rule) });
    if (rule.trigger.kind === "schedule")
      add("schedule", JSON.stringify(["rule", id]), {
        kind: "rule",
        ruleId: rule.id,
        version: rule.version,
        everyMs: String(rule.trigger.everyMs),
        offsetMs: String(rule.trigger.offsetMs),
      });
  }
  for (const s of await publicSchedules(db, state, manifest, head))
    add("schedule", s.id, {
      kind: s.kind,
      dueAt: s.due,
      priority: s.priority,
      catchUpClass: s.catchup,
    });
  return records;
}

export function physicalComparisonPage(
  input: PhysicalInput,
  left: Map<string, PublicRecord>,
  right: Map<string, PublicRecord>,
): ComparedPhysicalPage {
  const { cursor, limit, ...context } = input;
  const signature = digest(context);
  const rows: PhysicalDifference[] = [];
  for (const id of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const control = left.get(id),
      preview = right.get(id);
    if (control && preview && digest(control.value) === digest(preview.value)) continue;
    const origin = (preview ?? control)!;
    rows.push({
      kind: origin.kind,
      id: origin.id,
      change: !control ? "added" : !preview ? "removed" : "changed",
      control: control?.value ?? null,
      preview: preview?.value ?? null,
    });
    if (rows.length > PREVIEW_PHYSICAL_LIMITS.records)
      throw new BranchRefusedError("compare_too_large");
  }
  const [hash, offset] = cursor?.split(":") ?? [signature, "0"];
  const start = Number(offset);
  if (hash !== signature || (cursor && start >= rows.length))
    throw new BranchRefusedError("branch_base_mismatch");
  const page = rows.slice(start, start + limit);
  if (canonicalBytes(page).byteLength > PREVIEW_PHYSICAL_LIMITS.bytes)
    throw new BranchRefusedError("compare_too_large");
  return {
    label: "consequence",
    section: "physical-diff",
    through: input.through,
    status: rows.length ? "changed" : "unchanged",
    rows: page,
    nextCursor: start + page.length < rows.length ? `${signature}:${start + page.length}` : null,
  };
}
