import {
  BranchRefusedError,
  computePayloadHash,
  decodeCanonicalNode,
} from "@clockgrove/application";
import {
  type BrowserScope,
  type ComparedCausalEvents,
  type ComparedEventIdentity,
  type ComparedEventSource,
  ContractDecodeError,
  PREVIEW_METRICS_LIMITS,
  type PreviewDecisionComparisonRequest,
} from "@clockgrove/contracts";
import { materialWorldEvent, worldEventDeclaration, worldEventRole } from "@clockgrove/domain";
import {
  canonicalBytes,
  canonicalSerialize,
  sha256Hex,
  type WorldSemanticEvent,
} from "@clockgrove/kernel";
import type { PostgreSqlClient } from "@clockgrove/persistence";

type Request = Extract<PreviewDecisionComparisonRequest, { section: "causal-events" }>;
type Row = {
  event_id: string;
  command_id: string;
  causation_id: string | null;
  command_cause: string | null;
  event_type: string;
  simulation_time: string;
  payload_hash: string;
  within_schedule_retention: boolean;
  payload: { kernelEvent: unknown };
};
type Link = ComparedEventSource["parents"][number];
type Fact = {
  identity: ComparedEventIdentity;
  source: ComparedEventSource;
  semanticPayload: string;
};

const journalScope = `e.tenant_id=$1 AND e.world_id=$2 AND e.timeline_id=$3 AND e.partition_id=$4
  AND e.space_id=$5 AND e.partition_sequence>$6 AND e.partition_sequence<=$7
  AND e.privacy_class='public_scene' AND e.payload ? 'kernelEvent'`;

/** Read one authorized partition under the caller's pinned comparison snapshot. */
export async function readCausalWindow(
  client: PostgreSqlClient,
  scope: BrowserScope,
  partition: string,
  advanceCommandId: string,
  start: string,
  end: string,
) {
  const args = [
    scope.tenantId,
    scope.worldId,
    scope.timelineId,
    partition,
    scope.spaceId,
    start,
    end,
  ];
  // Source windows may contain matching events; only differing events consume the page limit.
  const size = await client.query(
    `SELECT count(*)::int AS count, coalesce(sum(bytes),0)::text AS bytes
    FROM (SELECT octet_length(e.event_bytes) AS bytes FROM clockgrove.events e WHERE ${journalScope}
    ) AS bounded`,
    args,
  );
  const { count, bytes } = size.rows[0] as { count: number; bytes: string };
  if (BigInt(bytes) > BigInt(PREVIEW_METRICS_LIMITS.historicalEventBytes))
    throw new BranchRefusedError("compare_too_large");
  const rows = await client.query(
    `SELECT e.event_id,e.command_id,e.causation_id,e.event_type,e.simulation_time::text,e.payload_hash,e.payload,
    r.attribution->>'immediateCauseId' AS command_cause,
    r.committed_at >= transaction_timestamp() - interval '90 days' AS within_schedule_retention FROM clockgrove.events e
    JOIN clockgrove.command_receipts r ON r.tenant_id=e.tenant_id AND r.command_id=e.command_id
      AND r.target_address->>'worldId'=e.world_id AND r.target_address->>'timelineId'=e.timeline_id AND r.routed_space_id=e.space_id AND r.status='committed'
    WHERE ${journalScope} ORDER BY e.partition_sequence`,
    args,
  );
  if (rows.rows.length !== count) throw new BranchRefusedError("branch_base_mismatch");
  const material = [];
  const occurrences = new Map<string, number>();
  const eventIds = new Map<string, ComparedEventIdentity>();
  const anchors = new Map<string, ComparedEventIdentity>();
  const references = new Map<string, string>();
  for (const row of rows.rows as Row[]) {
    const event = decodeCanonicalNode(row.payload.kernelEvent) as WorldSemanticEvent;
    if (
      !event ||
      event.type !== row.event_type ||
      event.simulationTime !== BigInt(row.simulation_time) ||
      typeof event.eventId !== "string" ||
      !worldEventDeclaration(event.type) ||
      computePayloadHash(row.payload) !== row.payload_hash
    )
      throw new BranchRefusedError("branch_base_mismatch");
    if (!materialWorldEvent(event)) continue;
    // Completed schedule sources may already have been retired outside the inspector's retention window.
    if (!row.within_schedule_retention && anchors.size && !anchors.has(row.command_id))
      return undefined;
    const identityBase = {
      simulationTime: row.simulation_time,
      type: event.type,
      actorId: worldEventRole(event, "actor"),
      targetId: worldEventRole(event, "target"),
    };
    const group = JSON.stringify(identityBase);
    const occurrence = occurrences.get(group) ?? 0;
    occurrences.set(group, occurrence + 1);
    const identity = { ...identityBase, occurrence };
    const key = JSON.stringify(identity);
    eventIds.set(row.event_id, identity);
    references.set(row.event_id, `event:${key}`);
    references.set(event.eventId, `event:${key}`);
    if (event.type === "movement.started" || event.type === "movement.replanned")
      references.set(event.payload.movement.movementId, `movement:${key}`);
    if (!anchors.has(row.command_id)) {
      anchors.set(row.command_id, identity);
      references.set(
        row.command_id,
        row.command_id === advanceCommandId ? "paired-advance" : `command:${key}`,
      );
    }
    material.push({ row, event, identity, key });
  }
  const bound = PREVIEW_METRICS_LIMITS.historicalEvents;
  const scheduledParents = new Map<string, Set<string>>();
  if (anchors.size > 1) {
    const schedules = await client.query(
      `SELECT scheduled_by_command_id, completed_by_command_id
      FROM clockgrove.partition_schedules WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=$4 AND space_id=$5
      AND scheduled_by_command_id=ANY($6::text[]) AND completed_by_command_id=ANY($6::text[])
      AND scheduled_by_command_id<>completed_by_command_id LIMIT $7`,
      [...args.slice(0, 5), [...anchors.keys()], bound + 1],
    );
    if (schedules.rows.length > bound) throw new BranchRefusedError("compare_too_large");
    for (const { scheduled_by_command_id: from, completed_by_command_id: to } of schedules.rows as {
      scheduled_by_command_id: string;
      completed_by_command_id: string;
    }[]) {
      const parents = scheduledParents.get(to) ?? new Set<string>();
      parents.add(from);
      scheduledParents.set(to, parents);
    }
  }
  const result = new Map<string, Fact>();
  let edgeCount = 0;
  for (const { row, event, identity, key } of material) {
    const parents: Link[] = [];
    const add = (relation: Link["relation"], source: ComparedEventIdentity | undefined) => {
      if (source && source !== identity) parents.push({ relation, source });
    };
    if (row.causation_id) add("event-cause", eventIds.get(row.causation_id));
    if (row.command_cause && row.command_cause !== row.command_id)
      add("command-cause", anchors.get(row.command_cause));
    for (const parent of scheduledParents.get(row.command_id) ?? [])
      add("scheduled-by", anchors.get(parent));
    edgeCount += parents.length;
    if (edgeCount > bound) throw new BranchRefusedError("compare_too_large");
    parents.sort((a, b) => compareText(JSON.stringify(a), JSON.stringify(b)));
    result.set(key, {
      identity,
      source: { eventId: row.event_id, commandId: row.command_id, parents },
      semanticPayload: materialPayload(event, references),
    });
  }
  return result;
}

/** Normalize only declared references. Literal strings in a physical payload keep their own meaning. */
function materialPayload(event: WorldSemanticEvent, references: ReadonlyMap<string, string>) {
  const payload: Record<string, unknown> = { ...event.payload };
  const parts: [string, string][] = [];
  const take = (fields: Record<string, unknown>, name: string, path = name) => {
    const id = fields[name];
    if (typeof id !== "string") return;
    const target = references.get(id);
    if (target === undefined) return;
    delete fields[name];
    parts.push([path, target]);
  };
  if (event.type === "social.demonstrated") take(payload, "consumptionKernelEventId");
  if (
    event.type === "social.lead-followed" ||
    event.type === "social.lead-offered" ||
    event.type === "social.refused"
  )
    take(payload, "invitationId");
  if (event.type.startsWith("movement.") || event.type.startsWith("social.")) {
    take(payload, "movementId");
    take(payload, "priorMovementId");
  }
  if (event.type === "movement.started" || event.type === "movement.replanned") {
    const movement = { ...event.payload.movement };
    for (const name of ["movementId", "priorMovementId", "successorId"])
      take(movement, name, `movement.${name}`);
    payload.movement = movement;
  }
  return canonicalSerialize([payload, parts]);
}

function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function compareCausalEvents(
  client: PostgreSqlClient,
  input: Request,
  partition: string,
  controlWindow: { start: string; end: string },
  previewWindow: { start: string; end: string },
): Promise<ComparedCausalEvents | { label: "consequence"; status: "unavailable" }> {
  if (
    BigInt(controlWindow.end) < BigInt(controlWindow.start) ||
    BigInt(previewWindow.end) < BigInt(previewWindow.start)
  )
    throw new BranchRefusedError("branch_base_mismatch");
  const { cursor, limit, ...window } = input;
  const binding = sha256Hex(canonicalBytes({ window, partition, controlWindow, previewWindow }));
  const [prefix, index] = cursor?.split(":") ?? [binding, "0"];
  if (prefix !== binding)
    throw new ContractDecodeError("comparison.cursor", "does not identify this recorded pair");
  const control = await readCausalWindow(
    client,
    { ...input.scope, timelineId: input.controlTimelineId },
    partition,
    input.controlCommandId,
    controlWindow.start,
    controlWindow.end,
  );
  if (!control) return { label: "consequence", status: "unavailable" };
  const preview = await readCausalWindow(
    client,
    { ...input.scope, timelineId: input.previewTimelineId },
    partition,
    input.previewCommandId,
    previewWindow.start,
    previewWindow.end,
  );
  if (!preview) return { label: "consequence", status: "unavailable" };
  const differences: ComparedCausalEvents["differences"][number][] = [];
  for (const key of new Set([...control.keys(), ...preview.keys()])) {
    const left = control.get(key);
    const right = preview.get(key);
    const identity = left?.identity ?? right?.identity;
    if (!identity) continue;
    const payloadChanged = left && right ? left.semanticPayload !== right.semanticPayload : null;
    if (
      left &&
      right &&
      !payloadChanged &&
      canonicalSerialize(left.source.parents) === canonicalSerialize(right.source.parents)
    )
      continue;
    differences.push({
      identity,
      control: left?.source ?? null,
      preview: right?.source ?? null,
      change: left && right ? "changed" : left ? "removed" : "added",
      payloadChanged,
    });
    if (differences.length > PREVIEW_METRICS_LIMITS.historicalEvents)
      throw new BranchRefusedError("compare_too_large");
  }
  differences.sort((a, b) => {
    const left = BigInt(a.identity.simulationTime);
    const right = BigInt(b.identity.simulationTime);
    return left < right
      ? -1
      : left > right
        ? 1
        : compareText(a.identity.type, b.identity.type) ||
          compareText(a.identity.actorId ?? "", b.identity.actorId ?? "") ||
          compareText(a.identity.targetId ?? "", b.identity.targetId ?? "") ||
          a.identity.occurrence - b.identity.occurrence;
  });
  const offset = Number(index);
  if (cursor && offset >= differences.length)
    throw new ContractDecodeError("comparison.cursor", "outside the recorded differences");
  const page = differences.slice(offset, offset + limit);
  if (
    new TextEncoder().encode(JSON.stringify(page)).byteLength >
    PREVIEW_METRICS_LIMITS.historicalEventBytes
  )
    throw new BranchRefusedError("compare_too_large");
  return {
    label: "consequence",
    section: "causal-events",
    status: differences.length ? "changed" : "unchanged",
    through: input.through,
    differences: page,
    nextCursor: offset + limit < differences.length ? `${binding}:${offset + limit}` : null,
  };
}
