import { buildSoakReport } from "./report.mjs";

/** Shared boundary for native collector and standalone host horizons. */
export function validateNativeSoakHorizon(horizonDays) {
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 365)
    throw new Error("Native soak horizon must be 1..365 days");
  return horizonDays;
}

const DAY = 86_400_000n;
const GAUGES = ["population", "foodAvailability", "unmetNeeds", "shelterUse"];
const COUNTERS = [
  "commands",
  "events",
  "actorActivations",
  "noOpHeartbeats",
  "modelCalls",
  "toolCalls",
];
const GROWTH = ["eventGrowth", "indexGrowth", "artifactGrowth", "storageGrowth"];
export const NATIVE_SOAK_MEASURES = Object.freeze([...COUNTERS, "schedules", ...GROWTH, ...GAUGES]);
const scoped = "tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4";

// One statement captures counters and the immutable physical replay cut together. Physical
// relation sizes include the entire clockgrove schema, so this requires a dedicated database.
const SNAPSHOT = `SELECT
  (SELECT count(*) FROM clockgrove.command_receipts WHERE tenant_id=$1
    AND target_address->>'worldId'=$2 AND target_address->>'timelineId'=$3
    AND routed_space_id=$4 AND status='committed')::text AS commands,
  (SELECT count(*) FROM clockgrove.events WHERE ${scoped})::text AS events,
  (SELECT count(*) FROM clockgrove.actor_activations WHERE ${scoped})::text AS "actorActivations",
  (SELECT count(*) FROM clockgrove.actor_activations WHERE ${scoped}
    AND reason->>'kind'='heartbeat' AND status='noop')::text AS "noOpHeartbeats",
  (SELECT coalesce(sum((quantities->>'calls')::numeric),0) FROM clockgrove.usage_events
    WHERE ${scoped} AND category='model_call'
      AND jsonb_typeof(quantities->'calls')='number')::text AS "modelCalls",
  (SELECT coalesce(sum((quantities->>'calls')::numeric),0) FROM clockgrove.usage_events
    WHERE ${scoped} AND category='tool_call'
      AND jsonb_typeof(quantities->'calls')='number')::text AS "toolCalls",
  (SELECT count(*) FROM clockgrove.usage_events WHERE ${scoped}
    AND category IN ('model_call','tool_call')
    AND (NOT quantities ? 'calls' OR jsonb_typeof(quantities->'calls') IS DISTINCT FROM 'number'))::text AS unknown,
  (SELECT coalesce(sum(octet_length(event_bytes)),0) FROM clockgrove.events
    WHERE ${scoped})::text AS "eventGrowth",
  (SELECT coalesce(sum(byte_length),0) FROM clockgrove.artifact_references
    WHERE ${scoped})::text AS "artifactGrowth",
  (SELECT coalesce(sum(pg_indexes_size(c.oid)),0) FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='clockgrove' AND c.relkind='r')::text AS "indexGrowth",
  (SELECT coalesce(sum(pg_total_relation_size(c.oid)),0) FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='clockgrove' AND c.relkind='r')::text AS "storageGrowth",
  simulation_time::text AS time, covered_head_sequence::text AS sequence,
  continuation IS NOT NULL AS unfinished
  FROM clockgrove.partition_states WHERE ${scoped} AND partition_id=$5`;

function integer(value, name) {
  const number = Number(value);
  if (
    (typeof value !== "number" && (typeof value !== "string" || !/^(0|[1-9]\d*)$/u.test(value))) ||
    !Number.isSafeInteger(number) ||
    number < 0
  )
    throw new Error(`Invalid native soak measurement: ${name}`);
  return number;
}

/**
 * Qualification-only reader. The caller quiesces writes and physical maintenance in its dedicated
 * database at each daily cut (MVCC alone cannot freeze relation sizes) and
 * supplies parameterized SQL and replay-backed ecology at the returned immutable sequence.
 * Only this scoped partition may receive writes between baseline and daily cuts; owner metrics
 * identify tenant/world rather than a partition. Other provisioned partitions stay idle.
 * The native metric sink must retain every point until drained: event reconciliation cannot
 * detect losing both points of an append that emitted no events but changed schedules.
 * Activations are durable actor wake records, not the scenario collector's routine drafts.
 * Additional consolidation and mode timing observations are opt-in: their caller supplies real
 * executed-job counts and independent native mode durations, never inferred missing telemetry.
 */
export async function startNativeSoak({
  query,
  readEcology,
  scope,
  seed,
  route,
  horizonDays,
  envelopes,
  dedicatedDatabase,
  additionalMeasures = [],
}) {
  if (dedicatedDatabase !== true) throw new Error("Native soak requires a dedicated database");
  if (!["off", "scripted"].includes(route)) throw new Error("Unknown native soak route");
  validateNativeSoakHorizon(horizonDays);
  scope = structuredClone(scope);
  const values = [
    scope.tenantId,
    scope.worldId,
    scope.timelineId,
    scope.spaceId,
    scope.partitionId,
  ];
  if (values.some((value) => typeof value !== "string" || value.length === 0))
    throw new Error("Native soak requires a complete scope");
  if (typeof seed !== "string" || seed.length === 0) throw new Error("Missing native soak seed");
  if (
    additionalMeasures.some(
      (measure) =>
        !["consolidationCalls", "catchUpDuration", "fastForwardDuration"].includes(measure),
    ) ||
    new Set(additionalMeasures).size !== additionalMeasures.length
  )
    throw new Error("Invalid additional native soak measures");
  const measures = [...NATIVE_SOAK_MEASURES, ...additionalMeasures];
  const limits = structuredClone(envelopes);
  for (const measure of measures) {
    const envelope = limits?.[measure];
    if (
      !envelope ||
      !Number.isFinite(envelope.minimum) ||
      !Number.isFinite(envelope.maximum) ||
      envelope.minimum > envelope.maximum
    )
      throw new Error(`Missing or invalid native soak envelope: ${measure}`);
  }
  async function snapshot() {
    const result = await query(SNAPSHOT, values);
    if (result.rows.length !== 1) throw new Error("Native soak requires exactly one partition");
    const row = result.rows[0];
    if (row.unfinished !== false) throw new Error("Native soak cut has an unfinished command");
    if (integer(row.unknown, "unknown usage") !== 0)
      throw new Error("Unknown native soak usage quantity");
    const counters = Object.fromEntries(
      [...COUNTERS, ...GROWTH].map((name) => [name, integer(row[name], name)]),
    );
    return { ...counters, time: BigInt(row.time), sequence: BigInt(row.sequence) };
  }
  const initial = await snapshot();
  let prior = initial;
  const days = [];
  let collecting = false;
  return {
    async observeDay({ day, metrics, additional = {} }) {
      if (collecting) throw new Error("Native soak observation already in progress");
      collecting = true;
      try {
        if (day !== days.length + 1 || day > horizonDays)
          throw new Error("Native soak days must be consecutive and within horizon");
        if (
          !Array.isArray(metrics) ||
          metrics.some(
            (point) => point.tenantId !== scope.tenantId || point.worldId !== scope.worldId,
          )
        )
          throw new Error("Native soak metrics have the wrong scope");
        const next = await snapshot();
        if (next.time !== initial.time + BigInt(day) * DAY || next.sequence < prior.sequence)
          throw new Error("Native soak cut is not the requested daily boundary");
        const points = metrics.filter((point) => point.name === "command_schedules_written");
        if (next.commands > prior.commands && points.length === 0)
          throw new Error("Missing native schedule-write measurements");
        const eventPoints = metrics.filter((point) => point.name === "command_events_written");
        const families = new Map();
        for (const point of eventPoints)
          families.set(point.label, (families.get(point.label) ?? 0) + 1);
        for (const point of points) families.set(point.label, (families.get(point.label) ?? 0) - 1);
        if (
          [...families.values()].some((count) => count !== 0) ||
          eventPoints.reduce((sum, point) => sum + integer(point.value, "events written"), 0) !==
            next.events - prior.events
        )
          throw new Error("Incomplete native command measurements");
        const ecology = await readEcology({
          fromSimulationTime: prior.time,
          throughSequence: next.sequence,
        });
        // Replay supplies physical gauges at the requested cut. Its temporal event window
        // excludes events at prior.time, whereas these baseline deltas must include them.
        const row = Object.fromEntries(
          [...COUNTERS, ...GROWTH].map((name) => [name, next[name] - prior[name]]),
        );
        for (const name of COUNTERS)
          if (row[name] < 0) throw new Error(`Native soak counter decreased: ${name}`);
        row.schedules = integer(
          points.reduce((sum, point) => sum + integer(point.value, "schedule writes"), 0),
          "schedule total",
        );
        row.population = integer(ecology.population, "population");
        row.foodAvailability = integer(ecology.foodAvailability, "foodAvailability");
        row.unmetNeeds = integer(ecology.averageUnmetNeeds, "unmetNeeds");
        row.shelterUse = integer(ecology.shelterUse, "shelterUse");
        if (row.unmetNeeds > 10000 || row.shelterUse > 10000)
          throw new Error("Invalid native ecology ratio");
        for (const name of additionalMeasures) {
          if (!Number.isFinite(additional[name]) || additional[name] < 0)
            throw new Error(`Invalid additional native soak measurement: ${name}`);
          row[name] =
            name === "consolidationCalls" ? integer(additional[name], name) : additional[name];
        }
        days.push(row);
        prior = next;
      } finally {
        collecting = false;
      }
    },
    report() {
      if (days.length !== horizonDays) throw new Error("Missing native soak daily observations");
      const samples = [];
      const append = (kind, index, rows) => {
        for (const measure of measures) {
          const gauge = GAUGES.includes(measure);
          const factor = gauge ? 1 : rows.length;
          const value = gauge
            ? rows.at(-1)[measure]
            : rows.reduce((sum, row) => sum + row[measure], 0);
          if (
            !Number.isFinite(value) ||
            (!measure.endsWith("Duration") && !Number.isSafeInteger(value))
          )
            throw new Error(`Native soak aggregate exceeds safe integer range: ${measure}`);
          samples.push({
            measure,
            period: { kind, index },
            value,
            unit: measure.endsWith("Duration")
              ? "ms"
              : ["unmetNeeds", "shelterUse"].includes(measure)
                ? "basis-points"
                : measure === "indexGrowth" || measure === "storageGrowth"
                  ? "postgres-schema-bytes"
                  : measure.endsWith("Growth")
                    ? "bytes"
                    : "count",
            envelope: {
              minimum: limits[measure].minimum * factor,
              maximum: limits[measure].maximum * factor,
            },
          });
        }
      };
      days.forEach((row, index) => append("day", index + 1, [row]));
      // Match the scenario collector's explicit 30-day reporting convention, including partial months.
      for (let index = 0; index < days.length; index += 30)
        append("month", index / 30 + 1, days.slice(index, index + 30));
      append("year", 1, days);
      return buildSoakReport({ engine: "native", route, seed, horizonDays, samples });
    },
  };
}

/** Equivalence of the reference world's conserved/structural outcomes, not learned choices. */
export function referenceStateInvariant(state, resourceChanges, totals) {
  return {
    simulationTime: state.simulationTime,
    weather: state.weather,
    environment: state.environment ?? null,
    lifecycle: state.lifecycle ?? null,
    processes: state.processes ?? null,
    ecology: state.ecology
      ? {
          ...state.ecology,
          plants: state.ecology.plants.map(({ wetnessRemainder: _, ...plant }) => plant),
          ...(state.ecology.waterHolders
            ? {
                waterHolders: state.ecology.waterHolders.map(
                  ({ collectionRemainder: _, evaporationRemainder: __, ...holder }) => holder,
                ),
              }
            : {}),
        }
      : null,
    spatialFrames: state.spatialFrames,
    spatialRegions: state.spatialRegions ?? null,
    anchorGraphs: state.anchorGraphs ?? null,
    entities: state.entities.map(
      ({
        objectId,
        spaceId,
        pose,
        needs,
        archetypeId,
        authoredComponentIds,
        shelter,
        weatherProtection,
        personality,
        conversationMode,
        resource,
      }) => ({
        objectId,
        spaceId,
        archetypeId,
        fixedPose: needs ? null : pose,
        authoredComponentIds: authoredComponentIds ?? null,
        shelter: shelter ?? null,
        weatherProtection: weatherProtection ?? null,
        personality: personality ?? null,
        conversationMode: conversationMode ?? null,
        resourceKind: resource?.kind ?? null,
      }),
    ),
    conservedResources: Object.fromEntries(
      Object.entries(totals).map(([kind, total]) => [kind, total - (resourceChanges[kind] ?? 0n)]),
    ),
  };
}

/** Full path differences stay visible beside the narrower declared equivalence invariant. */
export function physicalDifferences(left, right, path = "$physical") {
  if (Object.is(left, right)) return [];
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
    return [path];
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) =>
    !(key in left) || !(key in right)
      ? [`${path}.${key}`]
      : physicalDifferences(left[key], right[key], `${path}.${key}`),
  );
}
