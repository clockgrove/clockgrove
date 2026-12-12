import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { physicalWorldState, shelterMatches } from "../../../domain/src/index.ts";
import { canonicalBytes, executeWorldKernel } from "../../../kernel/src/index.ts";
import { runScenario, seedGenesis } from "../../../simulator/src/index.ts";
import { buildSoakReport } from "./report.mjs";

const DAY = 86_400_000n;
const GAUGES = new Set(["population", "foodAvailability", "unmetNeeds", "shelterUse"]);
export const SCENARIO_SOAK_MEASURES = Object.freeze([
  "commands",
  "events",
  "schedules",
  "actorActivations",
  "noOpHeartbeats",
  "modelCalls",
  "toolCalls",
  "consolidationCalls",
  "eventGrowth",
  "indexGrowth",
  "artifactGrowth",
  "storageGrowth",
  "catchUpDuration",
  "fastForwardDuration",
  ...GAUGES,
]);
const sha256 = async (bytes) => createHash("sha256").update(bytes).digest("hex");
const size = (value) => canonicalBytes(value).byteLength;
const empty = () => Object.fromEntries(SCENARIO_SOAK_MEASURES.map((name) => [name, 0]));

/**
 * Scenario storage is canonical encoded bytes, not heap size or PostgreSQL storage. indexGrowth
 * is the scheduler queue's encoded-byte delta; artifactGrowth is emitted cognitive record bytes;
 * eventGrowth is emitted event bytes; storageGrowth adds those to the state/queue byte delta.
 * No model/tool adapter exists in this engine, so their actual invocation counts are zero.
 * Scripted means kernel cognitive-seed evidence, whose consumed refs are returned separately.
 */
export async function runScenarioSoak({
  artifact,
  source,
  route,
  horizonDays,
  envelopes,
  residentArrivalDays = [],
  timeoutMs,
}) {
  if (!["off", "scripted"].includes(route)) throw new Error("Unknown soak route");
  // A fixture year matches the existing one-year long run; this host is deliberately finite.
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 365)
    throw new Error("Scenario soak horizon must be 1..365 days");
  if (
    !Array.isArray(residentArrivalDays) ||
    residentArrivalDays.length > 3 ||
    residentArrivalDays.some(
      (day, index) =>
        !Number.isInteger(day) ||
        day < 1 ||
        day >= horizonDays ||
        (index > 0 && day <= residentArrivalDays[index - 1]),
    )
  )
    throw new Error(
      "Resident arrivals must be up to three strictly increasing days before the horizon",
    );
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
    throw new Error("Scenario soak timeout must be positive");
  const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
  const arrived = new Map();
  for (const measure of SCENARIO_SOAK_MEASURES) {
    const envelope = envelopes?.[measure];
    if (
      !envelope ||
      !Number.isFinite(envelope.minimum) ||
      !Number.isFinite(envelope.maximum) ||
      envelope.minimum > envelope.maximum
    )
      throw new Error(`Missing or invalid envelope: ${measure}`);
  }
  const seed = await seedGenesis({ artifact, source }, { sha256 });
  if (!seed.ok) throw new Error(`Soak seed refused: ${JSON.stringify(seed.error)}`);
  const epoch = seed.value.bundle.state.simulationTime;
  const days = Array.from({ length: horizonDays }, empty);
  const dayFor = (time) =>
    Math.min(horizonDays - 1, Math.max(0, Number((BigInt(time) - epoch - 1n) / DAY)));
  const end = epoch + BigInt(horizonDays) * DAY;
  const snapshots = new Set();
  const commandIds = new Set();
  const routeState = (state) =>
    route === "off"
      ? { ...state, scriptedCognition: { schemaVersion: 1, source: "scripted", entries: [] } }
      : state;
  let priorStateBytes = size(routeState(seed.value.bundle.state));
  let priorIndexBytes = size(seed.value.bundle.schedules);
  let observationDay = 0;

  const advance = (key, to, mode, stepMs) => ({
    kind: "advance",
    key,
    to,
    mode,
    ...(stepMs === undefined ? {} : { stepMs }),
  });
  const catchUp = [];
  const variantBoundaries = { "catch-up": [], "fast-forward": [] };
  if (horizonDays > 1 && horizonDays <= 30)
    catchUp.push(advance("catch-intermediate", epoch + DAY, "fast-forward"));
  // Thirty-day reporting windows include the final partial month (tooling calendar convention).
  for (let day = 30; day < horizonDays; day += 30)
    catchUp.push(advance(`catch-${day}`, epoch + BigInt(day) * DAY, "fast-forward"));
  catchUp.push(advance("catch-end", end, "fast-forward"));
  const arrivals = new Set(residentArrivalDays);
  const arrivalPlan = (mode, cuts) => {
    const boundaries = [...new Set([...cuts, ...residentArrivalDays, horizonDays])].sort(
      (a, b) => a - b,
    );
    return boundaries.flatMap((day) => [
      advance(`span-${day}`, epoch + BigInt(day) * DAY, mode, mode === "live" ? DAY : undefined),
      ...(arrivals.has(day)
        ? [
            {
              kind: "command",
              key: `arrival-${day}`,
              type: "world.entity.create",
              version: 1,
              payload: {
                schemaVersion: 1,
                opId: `arrival-${day}`,
                action: "create",
                target: "entity",
                id: `soak.resident-${day}`,
                symbol: null,
                archetypeId: "fixture.resident-kind@1",
                spaceId: { id: "fixture.neighborhood" },
                locationId: { id: "fixture.den" },
              },
            },
          ]
        : []),
    ]);
  };
  const scenario = {
    kind: "clockgrove.scenario",
    schemaVersion: 1,
    name: "fixture-soak",
    pack: { id: artifact.packId, version: artifact.version },
    recording: "summarised",
    learning: "off",
    rules: "off",
    steps: arrivals.size === 0 ? [advance("span", end, "live", DAY)] : arrivalPlan("live", []),
    variants: [
      {
        name: "catch-up",
        steps:
          arrivals.size === 0
            ? catchUp
            : arrivalPlan(
                "fast-forward",
                catchUp.map((step) => Number((step.to - epoch) / DAY)),
              ),
      },
      {
        name: "fast-forward",
        steps:
          arrivals.size === 0
            ? [advance("span", end, "fast-forward")]
            : arrivalPlan("fast-forward", []),
      },
    ],
  };
  const result = await runScenario(
    { artifact, source, scenario },
    {
      sha256,
      ...(arrivals.size === 0
        ? {}
        : {
            authoredBranch: {
              principalId: "soak-author",
              worldMembershipId: "soak-author-membership",
            },
          }),
      onCognitiveRecord(run, _list, record) {
        if (run === "main") days[observationDay].artifactGrowth += size(record);
      },
      onConsolidationInvocation(run, _id, _actorId, time) {
        if (run === "main") days[dayFor(time)].consolidationCalls += 1;
      },
      driver: (run) => ({
        async call(original) {
          if (performance.now() >= deadline) throw new Error("Scenario soak deadline exceeded");
          // Private scripted evidence is optional WorldState input. Clearing it at the driver
          // boundary leaves physical state unchanged and prevents every kernel decision reading it.
          const state = routeState(original.partition.state);
          const input = { ...original, partition: { ...original.partition, state } };
          const started = performance.now();
          const outcome = executeWorldKernel(input);
          const duration = performance.now() - started;
          if (performance.now() >= deadline) throw new Error("Scenario soak deadline exceeded");
          if (!outcome.ok) throw new Error(`Soak kernel refused: ${JSON.stringify(outcome.error)}`);
          const value = outcome.result;
          const day = dayFor(value.state.simulationTime);
          if (run !== "main") {
            if (value.complete && input.input.command.type === "world.advance")
              variantBoundaries[run].push(Number((value.state.simulationTime - epoch) / DAY));
            days[day][run === "catch-up" ? "catchUpDuration" : "fastForwardDuration"] += duration;
            return outcome;
          }
          for (const event of value.events) {
            if (
              event.type !== "object.created" ||
              !event.payload.object.objectId.startsWith("soak.resident-")
            )
              continue;
            const id = event.payload.object.objectId;
            const schedule = value.schedules.find(
              (item) => item.kind === "world.decision" && item.payload.objectId === id,
            );
            arrived.set(id, {
              id,
              at: String(event.simulationTime),
              principalId: event.attribution.principalId,
              worldMembershipId: event.attribution.worldMembershipId,
              routineDueAt: schedule === undefined ? null : String(schedule.dueAt),
              routineDecisions: 0,
            });
          }
          for (const draft of value.decisionDrafts) {
            const arrival = arrived.get(draft.decision.objectId);
            if (draft.kind === "routine" && arrival) arrival.routineDecisions += 1;
          }
          observationDay = day;
          const bucket = days[day];
          const id = input.input.command.commandId;
          if (!commandIds.has(id)) {
            commandIds.add(id);
            bucket.commands += 1;
          }
          bucket.schedules += value.scheduleMutations.length;
          for (const draft of value.decisionDrafts) {
            if (draft.kind === "routine")
              days[dayFor(draft.decision.simulationTime)].actorActivations += 1;
          }
          // A no-op heartbeat is a completed advance with no event except the clock advancing.
          if (value.complete && value.events.every((event) => event.type === "time.advanced"))
            bucket.noOpHeartbeats += 1;
          for (const event of value.events) {
            const eventDay = days[dayFor(event.simulationTime)];
            eventDay.events += 1;
            eventDay.eventGrowth += size(event);
          }
          if (
            value.complete &&
            value.state.simulationTime > epoch &&
            (value.state.simulationTime - epoch) % DAY === 0n
          ) {
            const dead = new Set(
              value.state.lifecycle?.entries
                .filter((entry) => entry.death !== null)
                .map((entry) => entry.objectId),
            );
            const entities = value.state.entities.filter(
              (entity) => entity.needs && !dead.has(entity.objectId),
            );
            bucket.population = entities.length;
            bucket.foodAvailability = value.state.entities.reduce(
              (sum, entity) =>
                sum + (entity.resource?.kind === "food" ? entity.resource.quantity : 0),
              0,
            );
            // Same physical gauge definition as apps/runtime/src/ecology-measurements.ts.
            const thirst = new Map(
              value.state.wellbeing?.entries.map((entry) => [entry.objectId, entry.thirst]),
            );
            let unmet = 0;
            let needs = 0;
            for (const entity of entities) {
              unmet += entity.needs.hunger + entity.needs.wetness;
              needs += 2;
              const value = thirst.get(entity.objectId);
              if (value !== undefined) {
                unmet += value;
                needs += 1;
              }
            }
            bucket.unmetNeeds = needs === 0 ? 0 : Math.floor(unmet / needs);
            const sheltered = entities.filter((entity) =>
              value.state.entities.some((shelter) => shelterMatches(entity, shelter)),
            ).length;
            bucket.shelterUse =
              entities.length === 0 ? 0 : Math.floor((sheltered * 10000) / entities.length);
            const stateBytes = size(value.state);
            const indexBytes = size(value.schedules);
            bucket.indexGrowth += indexBytes - priorIndexBytes;

            bucket.storageGrowth += stateBytes - priorStateBytes + indexBytes - priorIndexBytes;
            priorStateBytes = stateBytes;
            priorIndexBytes = indexBytes;

            snapshots.add(day);
          }
          return outcome;
        },
      }),
    },
  );
  if (!result.ok) throw new Error(`Soak scenario refused: ${JSON.stringify(result.error)}`);
  if (snapshots.size !== horizonDays) throw new Error("Missing daily scenario snapshots");
  const runs = result.value.bundle.runs;
  const hashes = await Promise.all(
    runs.map(async (run) => {
      const physical = physicalWorldState(run.finalState);
      const { revision: _revision, ...stable } = physical;
      return {
        name: run.name,
        hash: await sha256(canonicalBytes(stable)),
        replay: run.replay.matches,
      };
    }),
  );
  if (hashes.some((run) => !run.replay || run.hash !== hashes[0].hash))
    throw new Error("Continuous, catch-up and fast-forward physical states diverged");
  for (const bucket of days) bucket.storageGrowth += bucket.eventGrowth + bucket.artifactGrowth;
  const samples = [];
  const append = (kind, index, values, span) => {
    for (const measure of SCENARIO_SOAK_MEASURES) {
      const base = envelopes[measure];
      const factor = GAUGES.has(measure) ? 1 : span;
      samples.push({
        measure,
        period: { kind, index },
        value: values[measure],
        unit: ["unmetNeeds", "shelterUse"].includes(measure)
          ? "basis-points"
          : measure.endsWith("Duration")
            ? "ms"
            : measure.endsWith("Growth")
              ? "canonical-bytes"
              : "count",
        envelope: { minimum: base.minimum * factor, maximum: base.maximum * factor },
      });
    }
  };
  const aggregate = (rows) =>
    Object.fromEntries(
      SCENARIO_SOAK_MEASURES.map((measure) => [
        measure,
        GAUGES.has(measure)
          ? rows.at(-1)[measure]
          : rows.reduce((sum, row) => sum + row[measure], 0),
      ]),
    );
  days.forEach((values, index) => append("day", index + 1, values, 1));
  for (let start = 0; start < horizonDays; start += 30) {
    const rows = days.slice(start, start + 30);
    append("month", start / 30 + 1, aggregate(rows), rows.length);
  }
  append("year", 1, aggregate(days), horizonDays);
  return {
    report: buildSoakReport({
      engine: "scenario",
      route,
      seed: seed.value.bundle.bundleHash,
      horizonDays,
      samples,
    }),
    equivalence: hashes,
    variantBoundaries,
    scriptedInputsUsed: runs[0].scriptedInputsUsed,
    dailyRoutineActivations: days.map((day) => day.actorActivations),
    workload: { residentArrivalDays: [...residentArrivalDays], arrivals: [...arrived.values()] },
  };
}
