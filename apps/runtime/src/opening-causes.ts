import {
  decodeCanonicalDocument,
  plainValue,
  type RuntimeAuthorizationContext,
  WORLD_GENESIS_CREATED,
} from "@clockgrove/application";
import { decodeOpaqueId, type EventId, type OpeningCause } from "@clockgrove/contracts";
import { type WorldEvent, worldEventRole } from "@clockgrove/domain";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import type { RuntimeScope } from "./types.js";

interface RecordedRun {
  events: readonly (WorldEvent & { eventId: string; call: number; ruleFiringId?: string })[];
  rules: {
    firings?: readonly {
      firingId: string;
      ruleId: string;
      commandId: string;
      trigger: { kind: string; key: string; perceived?: { eventId: string } };
    }[];
  };
}

// Called inside the inspector's audited read. The first partition owns the birth.
// Never substitute the town's current pack or a different timeline's installation.
export async function openingCauses(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  source?: EventId,
) {
  const categories = authorization.privacyCeiling.allowedCategories;
  if (!categories.includes("operator_evidence") || !categories.includes("public_scene")) return;
  const row = await withClientTransaction(client, { authorization }, async () => {
    const result = await client.query(
      `SELECT e.command_id, a.authoring_declarations->>'openingRun' AS opening
       FROM clockgrove_birth.world_birth_states b
       JOIN clockgrove_birth.pack_artifacts a USING (tenant_id,pack_id,pack_version)
       JOIN clockgrove.events e USING (tenant_id,world_id,timeline_id)
       WHERE b.tenant_id=$1 AND b.world_id=$2 AND b.timeline_id=$3 AND e.space_id=$4
         AND e.event_type=$5 AND b.birth_key IS NOT NULL`,
      [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, WORLD_GENESIS_CREATED],
    );
    return result.rows[0] as { command_id: string; opening: string | null } | undefined;
  });
  if (!row?.opening) return;
  const { run } = plainValue(decodeCanonicalDocument(row.opening)) as { run: RecordedRun };
  const firings = new Map(run.rules.firings?.map((f) => [f.firingId, f]));
  const id = (event: string) => decodeOpaqueId(`opening:${scope.worldId}:${event}`, "EventId");
  const opening = run.events.map((event): OpeningCause => {
    const firing = event.ruleFiringId ? firings.get(event.ruleFiringId) : undefined;
    const actor = worldEventRole(event, "actor") ?? event.attribution.effectiveActorId;
    const target = worldEventRole(event, "target");
    const root = event.attribution.causalRootActionId;
    const trigger = firing?.trigger;
    const parent = trigger?.kind === "event" ? trigger.key : trigger?.perceived?.eventId;
    return {
      eventId: id(event.eventId),
      type: event.type,
      simulationTime: event.simulationTime.toString(),
      call: event.call,
      ...(actor && { actor }),
      ...(target && { target }),
      ...(root && { root }),
      ...(firing && {
        rule: {
          id: firing.ruleId,
          commandId: firing.commandId,
          trigger: firing.trigger.kind,
          key: firing.trigger.key,
          ...(parent && { source: id(parent) }),
        },
      }),
    };
  });
  if (source && !opening.some((e) => e.eventId === source)) return;
  return { commandId: decodeOpaqueId(row.command_id, "CommandId"), opening };
}
