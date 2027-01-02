import { InspectionIntegrityError, retainedTraces } from "@clockgrove/application";
import type { CommandId, PreviewDispatchIntents } from "@clockgrove/contracts";
import { recordedWhyTraces } from "./inspector.js";

export function recordedExecutionWork(
  commandId: CommandId,
  committedEvents: number,
  delta: unknown,
) {
  const traces = recordedWhyTraces(
    commandId,
    retainedTraces(commandId, { projectionDelta: delta }),
  );
  return {
    committedEvents,
    retainedRoutineDecisions: traces.status === "available" ? traces.drafts.length : null,
  };
}

/** Independent advances may have no counters. A completed paired step always records them. */
export function recordedWindowDraws(
  commandId: CommandId,
  delta: unknown,
  paired: boolean,
): string | null {
  if (!delta || typeof delta !== "object" || !("previewRandomDraws" in delta)) {
    if (paired) throw new InspectionIntegrityError(commandId, "traces");
    return null;
  }
  const pair = delta.previewRandomDraws;
  if (
    pair &&
    typeof pair === "object" &&
    "before" in pair &&
    "after" in pair &&
    typeof pair.before === "string" &&
    typeof pair.after === "string" &&
    /^(0|[1-9][0-9]*)$/u.test(pair.before) &&
    /^(0|[1-9][0-9]*)$/u.test(pair.after)
  ) {
    const draws = BigInt(pair.after) - BigInt(pair.before);
    if (draws >= 0n) return draws.toString();
  }
  throw new InspectionIntegrityError(commandId, "traces");
}

export function recordedDispatchIntents(
  commandId: CommandId,
  delta: unknown,
  paired: boolean,
): PreviewDispatchIntents | null {
  if (!delta || typeof delta !== "object" || !("previewDispatchIntents" in delta)) {
    if (paired) throw new InspectionIntegrityError(commandId, "events");
    return null;
  }
  const saved = delta.previewDispatchIntents;
  if (!saved || typeof saved !== "object") throw new InspectionIntegrityError(commandId, "events");
  const count = (key: keyof PreviewDispatchIntents) => {
    const value = (saved as Record<string, unknown>)[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      throw new InspectionIntegrityError(commandId, "events");
    return value;
  };
  return {
    "world-reactions": count("world-reactions"),
    "cognitive-indexing": count("cognitive-indexing"),
    "external-effects": count("external-effects"),
  };
}

/** Fixture fibers bind model and effect evidence to this paired run, rather than a time window. */
export async function recordedPairedExecution(
  client: import("@clockgrove/persistence").PostgreSqlClient,
  scope: import("@clockgrove/contracts").BrowserScope,
  timelines: readonly string[],
  runKey: string | undefined,
  fixture: boolean,
  allowed: boolean,
) {
  if (!allowed)
    return {
      simulationCostMicrousd: { status: "withheld" as const },
      simulatedEffects: { status: "withheld" as const },
    };
  if (!runKey)
    return {
      simulationCostMicrousd: { status: "unavailable" as const },
      simulatedEffects: { status: "unavailable" as const },
    };
  const sides = await Promise.all(
    timelines.map(async (timeline) => {
      if (!fixture) return { cost: "0", effects: 0 };
      const result = await client.query(
        `WITH fibers AS (
      SELECT run_id FROM clockgrove.conversation_turn_fibers
      WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND preview_fixture_run_key=$4 AND phase='completed'
    ), steps AS (
      SELECT s.* FROM clockgrove.run_steps s JOIN fibers f USING(run_id) WHERE s.tenant_id=$1
    ) SELECT (SELECT count(*)::text FROM fibers) AS fibers,
      (SELECT CASE WHEN count(*)=count(cost_microusd) THEN coalesce(sum(cost_microusd),0)::text END FROM steps WHERE kind IN ('model_attempt','policy_shadow','tool_execution')) AS cost,
      ((SELECT count(*) FROM steps WHERE kind='tool_execution' AND tool_evidence->>'status'='simulated') +
       (SELECT count(*) FROM clockgrove.usage_events u JOIN fibers f USING(run_id) WHERE u.tenant_id=$1 AND u.world_id=$2 AND u.timeline_id=$3 AND u.category='delivery' AND u.status='delivered'))::text AS effects`,
        [scope.tenantId, scope.worldId, timeline, runKey],
      );
      const row = result.rows[0] as { fibers: string; cost: string | null; effects: string };
      return row.fibers === "1" ? { cost: row.cost, effects: Number(row.effects) } : undefined;
    }),
  );
  const [control, preview] = sides;
  if (!control || !preview)
    return {
      simulationCostMicrousd: { status: "unavailable" as const },
      simulatedEffects: { status: "unavailable" as const },
    };
  return {
    simulationCostMicrousd: {
      status: "recorded" as const,
      control: control.cost,
      preview: preview.cost,
    },
    simulatedEffects: {
      status: "recorded" as const,
      control: control.effects,
      preview: preview.effects,
    },
  };
}
