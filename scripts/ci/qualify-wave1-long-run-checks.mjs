// The Wave 1 plan §9.3 long-run invariants and the declared small-step versus aggregate equivalence,
// read from one decoded summarised scenario bundle (packages/simulator/docs/scenarios.md). Pure: no
// clock, I/O or randomness; bigints stay bigints.
import { createHash } from "node:crypto";
import "../../packages/simulator/cli/typescript-hooks.mjs";

// After the hooks: a static import of the domain would be resolved before they are registered.
const { isIntegrationEventType } = await import("../../packages/domain/src/events/world-events.ts");

export const SMALL_STEP_RUN = "main";
export const AGGREGATE_RUN = "aggregate";
export const EQUIVALENCE_ID = "small-step-vs-aggregate";
/** The kernel invariant whose whole-run verdict the simulator records in `summary.conservation`. */
export const CONSERVATION_CHECK = "resource.quantity-conservation@1";

/** `LIFECYCLE_MAX_LINEAGE` in packages/domain/src/lifecycle/lifecycle.ts: the dead kept in the lineage. */
export const LIFECYCLE_MAX_LINEAGE = 1024;

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value) =>
  JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? `${item}n` : item));
export const summaryHash = (value) =>
  `sha256:${createHash("sha256").update(text(value)).digest("hex")}`;

function subjectEvents(run) {
  const table = new Map();
  for (const subject of run.summary.subjects)
    table.set(subject.objectId, new Map(subject.events.map((entry) => [entry.type, entry])));
  return table;
}

function deathTimes(run) {
  const deaths = new Map();
  for (const [objectId, events] of subjectEvents(run)) {
    const died = events.get("lifecycle.died");
    if (died) deaths.set(objectId, died.first);
  }
  return deaths;
}

/** Checks one run; each problem is a short text naming the run and the object. */
const perRun = (bundle, check) =>
  bundle.runs.flatMap((run) => check(run).map((problem) => `${run.name}: ${problem}`));

const CHECKS = [
  {
    id: "no-negative-or-conjured-resources",
    invariant: "no negative/conjured resources",
    evidence: `finalState quantities; summary.conservation, the kernel's ${CONSERVATION_CHECK} verdict over the run; summary.resources: per kind, initial plus journaled cause deltas (consumption negative) equals the final total`,
    run(bundle) {
      return perRun(bundle, (run) => {
        const problems = [];
        if (!Array.isArray(run.summary.resources))
          return ["summary.resources is missing, so conservation cannot be decided"];
        const conservation = run.summary.conservation;
        if (!isRecord(conservation) || conservation.check !== CONSERVATION_CHECK)
          problems.push(`summary.conservation does not carry the kernel's ${CONSERVATION_CHECK}`);
        else if (conservation.violation !== null)
          problems.push(`${CONSERVATION_CHECK} is violated at ${conservation.violation}`);
        for (const entity of run.finalState.entities)
          if (
            entity.resource &&
            !(Number.isSafeInteger(entity.resource.quantity) && entity.resource.quantity >= 0)
          )
            problems.push(`${entity.objectId} holds quantity ${text(entity.resource.quantity)}`);
        // Conservation: each kind's initial total plus its journaled causes is its final total.
        for (const { kind, initial, causes } of run.summary.resources) {
          const expected = causes.reduce((total, cause) => total + cause.quantity, initial);
          const final = run.finalState.entities.reduce(
            (total, entity) =>
              entity.resource?.kind === kind && Number.isSafeInteger(entity.resource.quantity)
                ? total + BigInt(entity.resource.quantity)
                : total,
            0n,
          );
          if (expected !== final)
            problems.push(`${kind} totals ${final} but initial plus causes is ${expected}`);
        }
        return problems;
      });
    },
  },
  {
    id: "no-orphans-or-containment-cycles",
    invariant: "no orphan active objects or containment cycles",
    evidence:
      "finalState: entities, containment, lifecycle entries and lineage, wellbeing entries; summary.subjects names only objects",
    run(bundle) {
      return perRun(bundle, (run) => {
        const problems = [];
        const { entities, lifecycle, wellbeing } = run.finalState;
        const ids = new Set(entities.map((entity) => entity.objectId));
        if (ids.size !== entities.length) problems.push("entity ids are not unique");
        const container = new Map(
          entities
            .filter((entity) => entity.locationId !== undefined)
            .map((e) => [e.objectId, e.locationId]),
        );
        for (const [objectId, locationId] of container) {
          if (!ids.has(locationId)) problems.push(`${objectId} is inside missing ${locationId}`);
          const seen = new Set([objectId]);
          for (let at = container.get(objectId); at !== undefined; at = container.get(at)) {
            if (seen.has(at)) {
              problems.push(`${objectId} is in a containment cycle through ${at}`);
              break;
            }
            seen.add(at);
          }
        }
        // The dead a birth moved out of the counted state live on in `lifecycle.lineage` (#358);
        // past its bound the earliest of them leave the state, and only their events remain.
        const lineage = lifecycle?.lineage ?? [];
        const lineageIds = new Set(lineage.map((dead) => dead.objectId));
        const events = subjectEvents(run);
        const evicted = (objectId) =>
          lineage.length >= LIFECYCLE_MAX_LINEAGE && events.get(objectId)?.has("lifecycle.died");
        const lifecycleIds = new Set((lifecycle?.entries ?? []).map((entry) => entry.objectId));
        for (const objectId of lineageIds) {
          if (ids.has(objectId) || lifecycleIds.has(objectId))
            problems.push(`lineage entry ${objectId} is still counted`);
          lifecycleIds.add(objectId);
        }
        for (const entry of [...(lifecycle?.entries ?? []), ...lineage]) {
          if (!ids.has(entry.objectId) && !lineageIds.has(entry.objectId))
            problems.push(`lifecycle entry ${entry.objectId} has no object`);
          for (const parent of entry.parentIds)
            if (!lifecycleIds.has(parent) && !evicted(parent))
              problems.push(`${entry.objectId} names missing parent ${parent}`);
        }
        for (const entry of wellbeing?.entries ?? [])
          if (!ids.has(entry.objectId))
            problems.push(`wellbeing entry ${entry.objectId} has no object`);
        for (const objectId of events.keys())
          if (!ids.has(objectId) && !lineageIds.has(objectId) && !evicted(objectId))
            problems.push(`events name ${objectId}, which is no object`);
        return problems;
      });
    },
  },
  {
    id: "no-duplicate-births-deaths-schedules",
    invariant: "no duplicate births/deaths/schedules",
    evidence:
      "summary.subjects: lifecycle.born and lifecycle.died counts against lifecycle entries; summary.scheduleDuplicateIds; schedule.remaining",
    run(bundle) {
      return perRun(bundle, (run) => {
        const problems = [];
        // A life is in `entries` or, once a birth moved it out, in `lifecycle.lineage` (#358).
        const lives = [
          ...(run.finalState.lifecycle?.entries ?? []),
          ...(run.finalState.lifecycle?.lineage ?? []),
        ];
        const entries = new Map(lives.map((e) => [e.objectId, e]));
        if (entries.size !== lives.length) problems.push("lifecycle entries are not unique");
        // Past the lineage bound the earliest dead leave the state; only their events remain.
        const full = (run.finalState.lifecycle?.lineage ?? []).length >= LIFECYCLE_MAX_LINEAGE;
        const died = new Set();
        for (const [objectId, events] of subjectEvents(run)) {
          const born = events.get("lifecycle.born");
          const death = events.get("lifecycle.died");
          if (born && born.count !== 1) problems.push(`${objectId} was born ${born.count} times`);
          const gone = full && death !== undefined && !entries.has(objectId);
          if (born && !gone && entries.get(objectId)?.bornAt !== born.first)
            problems.push(`${objectId} birth event disagrees with its lifecycle entry`);
          if (death && death.count !== 1) problems.push(`${objectId} died ${death.count} times`);
          if (death) died.add(objectId);
          if (death && !gone && entries.get(objectId)?.death?.diedAt !== death.first)
            problems.push(`${objectId} death event disagrees with its lifecycle entry`);
        }
        for (const [objectId, entry] of entries)
          if (entry.death !== null && !died.has(objectId))
            problems.push(`${objectId} is dead without a lifecycle.died event`);
        if (run.summary.scheduleDuplicateIds !== 0)
          problems.push(`${run.summary.scheduleDuplicateIds} duplicate schedule ids`);
        const remaining = run.schedule.remaining.map((item) => item.scheduleId);
        if (new Set(remaining).size !== remaining.length)
          problems.push("remaining schedule ids are not unique");
        return problems;
      });
    },
  },
  {
    id: "event-volume-bounded",
    invariant: "bounded event volume relative to semantic transitions",
    evidence:
      "eventCounts: small-step against aggregate per type, declared integration types within one final group per step; per-chunk commands",
    run(bundle) {
      const problems = [];
      const [small, aggregate] = [SMALL_STEP_RUN, AGGREGATE_RUN].map((name) =>
        bundle.runs.find((run) => run.name === name),
      );
      if (!small || !aggregate) return [`runs ${SMALL_STEP_RUN} and ${AGGREGATE_RUN} are required`];
      // Stepping finely adds integration events only, as the world event vocabulary declares them: any
      // other type (a duplicated routine.selected, a re-emitted schedule event) may not grow at all.
      const types = new Set([
        ...Object.keys(small.eventCounts),
        ...Object.keys(aggregate.eventCounts),
      ]);
      let integrationExtra = 0;
      for (const type of [...types].sort()) {
        const extra = (small.eventCounts[type] ?? 0) - (aggregate.eventCounts[type] ?? 0);
        if (isIntegrationEventType(type)) integrationExtra += extra;
        else if (extra > 0)
          problems.push(
            `${small.commands.length} small steps emitted ${extra} more ${type} than the aggregate`,
          );
      }
      // The integration events themselves: at most a tenth more, or one final group per step
      // (needs/wellbeing per actor, one per plant/water holder, and time.advanced). Since unchanged
      // decisions journal nothing, the final groups can be most of a short run's events.
      const { entities, wellbeing, ecology } = aggregate.finalState;
      const actors = entities.filter((entity) => entity.actor !== undefined).length;
      const finalGroup =
        actors * (wellbeing ? 2 : 1) +
        (ecology?.plants.length ?? 0) +
        (ecology?.waterHolders?.length ?? 0) +
        1;
      const allowance = Math.max(
        Math.ceil(aggregate.events.count / 10),
        small.commands.length * finalGroup,
      );
      if (integrationExtra > allowance)
        problems.push(
          `${small.commands.length} small steps emitted ${integrationExtra} more integration events than the aggregate, above ${allowance}`,
        );
      for (const run of bundle.runs)
        for (const command of run.commands)
          if (
            command.role === "advance" &&
            command.outcome.events > command.payload.maxEvents * command.outcome.calls
          )
            problems.push(
              `${run.name}: ${command.step}:${command.chunk} exceeded its event budget`,
            );
      return problems;
    },
  },
  {
    id: "scheduler-queue-bounded",
    invariant: "bounded scheduler queue under world policy",
    evidence: "summary.schedulePeak, schedule.remaining, lifecycle entries against maxPopulation",
    run(bundle, context) {
      return perRun(bundle, (run) => {
        const problems = [];
        const deaths = deathTimes(run);
        const born = [...subjectEvents(run).values()].filter((events) =>
          events.has("lifecycle.born"),
        );
        // One decision entry per actor: the initial actors plus every actor born in the run. A keyed
        // remain-in-region entry is at most one per object and dwell region of the final state.
        const dwellRegions = (run.finalState.spatialRegions ?? []).filter(
          (region) => region.dwell !== undefined,
        ).length;
        // The dead moved to the lineage (#358) were objects when the peak was reached.
        const objects =
          run.finalState.entities.length + (run.finalState.lifecycle?.lineage ?? []).length;
        const bound = run.schedule.initial.length + born.length + objects * dwellRegions;
        if (run.summary.schedulePeak > bound)
          problems.push(`schedule peaked at ${run.summary.schedulePeak}, above ${bound}`);
        for (const item of run.schedule.remaining) {
          const objectId = isRecord(item.payload) ? item.payload.objectId : undefined;
          if (objectId !== undefined && deaths.has(objectId))
            problems.push(`dead ${objectId} still has ${item.kind} queued`);
        }
        const living = (run.finalState.lifecycle?.entries ?? []).filter((e) => e.death === null);
        if (context.maxPopulation !== null && living.length > context.maxPopulation)
          problems.push(
            `${living.length} living actors exceed maxPopulation ${context.maxPopulation}`,
          );
        return problems;
      });
    },
  },
  {
    id: "deterministic-summaries",
    invariant: "deterministic population, resource, and lifecycle summary hashes",
    evidence: "replay.matches per run and replayVerified",
    run(bundle) {
      const problems = perRun(bundle, (run) =>
        run.replay.matches ? [] : ["replay does not match"],
      );
      if (bundle.replayVerified !== true) problems.push("replayVerified is not true");
      return problems;
    },
  },
  {
    id: "decision-references-resolve",
    invariant: "all decision/action references resolve",
    evidence:
      "summary.undispatchedDecisions, scriptedInputsUsed, finalState selected action targets",
    run(bundle) {
      const scripted = new Set(bundle.scriptedInputs.map((input) => input.ref));
      return perRun(bundle, (run) => {
        const problems = [];
        const ids = new Set(run.finalState.entities.map((entity) => entity.objectId));
        if (run.summary.undispatchedDecisions !== 0)
          problems.push(`${run.summary.undispatchedDecisions} decisions could not be dispatched`);
        for (const ref of run.scriptedInputsUsed)
          if (!scripted.has(ref)) problems.push(`scripted input ${ref} is not declared`);
        for (const entity of run.finalState.entities) {
          const target = entity.selectedAction?.targetObjectId;
          if (target !== undefined && !ids.has(target))
            problems.push(`${entity.objectId} targets missing ${target}`);
        }
        return problems;
      });
    },
  },
  {
    id: "dead-actors-inactive",
    invariant: "no inactive/dead actor performs ordinary autonomous actions",
    evidence:
      "summary.subjects: the journal's lifecycle.died time; summary.causes: every event the actor performed (declared actor, attribution, payload actorId), none after its death",
    run(bundle) {
      return perRun(bundle, (run) => {
        const problems = [];
        const deaths = deathTimes(run);
        // Every journaled event the actor performed, whatever its type: the world vocabulary's
        // declared actor (movement, eating, conceiving), the attribution's effective actor and the
        // payload's actorId, so pack-declared verbs count. Proven through the engine in
        // tests/ci/qualify-wave1-long-runs.test.mjs ("dead-actors-inactive refuses an event the engine
        // attributes to an actor after its death").
        for (const { actorId, events } of run.summary.causes)
          for (const { type, last } of events) {
            const diedAt = deaths.get(actorId);
            if (diedAt !== undefined && last > diedAt)
              problems.push(`${actorId} caused ${type} after its death`);
          }
        return problems;
      });
    },
  },
  {
    id: "no-private-perception-in-public-view",
    invariant: "no private perception appears in public client-view input",
    evidence: "perception count and digest only; record contents need a full recording",
    // A summarised run keeps only the perception count and digest, so the record contents are not
    // observable here; full recordings (differential-perception, kernel long-run probe) prove it.
    observable: false,
    run: () => [],
  },
  {
    id: "declared-equivalence",
    invariant: "small-step and aggregate progression meet the declared equivalence",
    evidence: "the declared small-step-vs-aggregate equivalence result",
    run(bundle) {
      const declared = bundle.equivalences.find((item) => item.id === EQUIVALENCE_ID);
      if (!declared) return [`equivalence ${EQUIVALENCE_ID} is not declared`];
      if (declared.left !== SMALL_STEP_RUN || declared.right !== AGGREGATE_RUN)
        return [`${EQUIVALENCE_ID} does not compare ${SMALL_STEP_RUN} with ${AGGREGATE_RUN}`];
      return declared.equivalent === true
        ? []
        : [`${EQUIVALENCE_ID} differs in ${declared.differences.join(", ")}`];
    },
  },
  {
    id: "scenario-assertions",
    invariant: "every assertion of the scenario document passes",
    evidence: "the bundle's assertion results",
    run: (bundle) =>
      bundle.assertions.filter((item) => item.passed !== true).map((item) => `${item.id} failed`),
  },
];

/**
 * Runs every check on a decoded summarised bundle. `context.maxPopulation` is the pack lifecycle
 * policy's bound, or null when the pack declares none. Each result names the summarised `evidence` it
 * reads and is `passed`, `failed` or
 * `not-observable` (the evidence is not in a summarised recording; never counted as passed).
 */
export function checkLongRunBundle(bundle, context = { maxPopulation: null }) {
  const recorded = bundle.runs.every(
    (run) => run.recording === "summarised" && isRecord(run.summary),
  );
  return CHECKS.map(({ id, invariant, evidence, observable = true, run }) => {
    if (!recorded)
      return {
        id,
        invariant,
        evidence,
        status: "failed",
        problems: ["every run must be summarised"],
      };
    if (!observable) return { id, invariant, evidence, status: "not-observable", problems: [] };
    let problems;
    try {
      problems = run(bundle, context);
    } catch (error) {
      problems = [`the bundle does not have the expected shape: ${error.message}`];
    }
    return {
      id,
      invariant,
      evidence,
      status: problems.length ? "failed" : "passed",
      problems: problems.slice(0, 20),
    };
  });
}

/** Population, resource and lifecycle summary hashes of the small-step run's final state. */
export function summaryHashes(bundle) {
  const run = bundle.runs.find((item) => item.name === SMALL_STEP_RUN);
  const { entities, lifecycle } = run.finalState;
  return {
    finalStateHash: run.finalStateHash,
    // Every life the state still holds: counted entries and the dead a birth moved to the lineage (#358).
    population: summaryHash(
      [...(lifecycle?.entries ?? []), ...(lifecycle?.lineage ?? [])].map((entry) => [
        entry.objectId,
        entry.death === null,
      ]),
    ),
    resources: summaryHash(
      entities
        .filter((entity) => entity.resource)
        .map((entity) => [entity.objectId, entity.resource]),
    ),
    lifecycle: summaryHash(
      run.summary.subjects.map((subject) => [
        subject.objectId,
        subject.events.filter((entry) => entry.type.startsWith("lifecycle.")),
      ]),
    ),
  };
}
