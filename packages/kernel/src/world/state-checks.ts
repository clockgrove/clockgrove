import type { ObjectId } from "@clockgrove/contracts";
import {
  authoredEntity,
  authoredPortal,
  ecologyDisagreement,
  ecologyPlaceDisagreement,
  ecologySpoils,
  environmentDisagreement,
  LIFECYCLE_MAX_ENTRIES,
  lifecycleDisagreement,
  livesKept,
  surfaceDisagreement,
  validateWorldState,
  WORLD_MAX_THINGS,
  type WorldState,
  wellbeingDisagreement,
  worldProcessDisagreement,
} from "@clockgrove/domain";
import { PIECE_ARCHETYPE } from "../breakage.js";
import { isBroughtArchetype } from "../brought.js";
import { canonicalSerialize } from "../canonical.js";
import type { RegistrationResult } from "../execute/refusal.js";
import { reduceOnce } from "../reducers/world.js";
import { createScheduleQueue } from "../scheduler.js";
import { PLAN_MATCHES_ACTION_CHECK, utilityPlanDisagreement } from "../systems/utility/index.js";
import type { ScheduledKernelInput } from "../transition.js";
import {
  ECOLOGY_CHECK,
  ENVIRONMENT_CHECK,
  FIRST_DUE_CHECK,
  LIFECYCLE_CHECK,
  SURFACE_CHECK,
  WELLBEING_CHECK,
  type WorldCheckRegistry,
  type WorldInvariantSubject,
  type WorldPrecondition,
  worldPayload,
} from "./checks.js";
import { waterAt } from "./continuous.js";
import { executing, thingsInWorld } from "./executing.js";
import { WETNESS_SCALE } from "./limits.js";
import { processJournalDisagreement } from "./processes.js";
import { decisionsOf } from "./schedules.js";
import { surfaceJournalDisagreement } from "./surfaces.js";
import { gestatingCount } from "./things.js";

/** The actors with needs, which `world.actor-bound@1` keeps within `LIFECYCLE_MAX_ENTRIES`. */
function actorCount(state: WorldState) {
  let actors = 0;
  for (const entity of state.entities) if (entity.needs !== undefined) actors++;
  return actors;
}

/** Whether `state` is part of what the pack declares: what an act reads, or one place of a world. */
const inPart = (state: WorldState): boolean =>
  executing.place !== undefined || state.place !== undefined;

export function registerWorldChecks(
  preconditions: WorldCheckRegistry<WorldPrecondition>,
  invariants: WorldCheckRegistry<WorldInvariantSubject>,
): RegistrationResult {
  const results = [
    preconditions.register({
      name: "world.advance.no-weather-change",
      version: 1,
      commands: ["world.advance"],
      check: (context) =>
        worldPayload(context).rainIntensity === undefined ? undefined : "payload.rainIntensity",
    }),
    preconditions.register({
      name: "world.weather.bounded-current-time-intensity",
      version: 1,
      commands: ["world.weather.set"],
      check: (context) => {
        const payload = worldPayload(context);
        if (context.input.continuation !== undefined) return "continuation";
        if (
          !Number.isSafeInteger(payload.rainIntensity) ||
          (payload.rainIntensity ?? -1) < 0 ||
          (payload.rainIntensity ?? 10001) > 10000
        )
          return "payload.rainIntensity";
        return undefined;
      },
    }),
    preconditions.register({
      name: "process.state-matches-policy",
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => worldProcessDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: "process.journaled-commands",
      version: 1,
      readsPolicy: true,
      check: ({ initial, state, events }) =>
        executing.policy === undefined
          ? undefined
          : processJournalDisagreement(executing.policy, initial, state, events),
    }),
    preconditions.register({
      name: SURFACE_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => surfaceDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: SURFACE_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state }) =>
        executing.policy === undefined ? undefined : surfaceDisagreement(executing.policy, state),
    }),
    invariants.register({
      name: "surface.journaled",
      version: 1,
      readsPolicy: true,
      check: ({ initial, events }) => surfaceJournalDisagreement(initial, events),
    }),
    preconditions.register({
      name: ENVIRONMENT_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => environmentDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: ENVIRONMENT_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state }) =>
        executing.policy === undefined
          ? undefined
          : environmentDisagreement(executing.policy, state),
    }),
    preconditions.register({
      name: ECOLOGY_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) =>
        (inPart(state) ? ecologyPlaceDisagreement : ecologyDisagreement)(
          input.pack.pack.policy,
          state,
        ),
    }),
    invariants.register({
      name: ECOLOGY_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ initial, state, events }) => {
        if (executing.policy === undefined) return undefined;
        const disagreement = (inPart(state) ? ecologyPlaceDisagreement : ecologyDisagreement)(
          executing.policy,
          state,
        );
        if (disagreement !== undefined) return disagreement;
        const weatherIndex = events.findIndex(
          (event) =>
            event.type === "resource.weather-integrated" &&
            !executing.policy!.ecology?.waterHolders?.some(
              (holder) => holder.objectId === event.payload.objectId,
            ),
        );
        if (weatherIndex >= 0) return `events[${weatherIndex}].payload.objectId`;
        if ((executing.policy.ecology?.waterHolders?.length ?? 0) > 0) {
          let weatherState = initial;
          const boundaryWater = new Map<string, ReturnType<typeof waterAt>>();
          for (const [index, event] of events.entries()) {
            if (event.type === "weather.transitioned") {
              for (const entry of weatherState.ecology?.waterHolders ?? [])
                boundaryWater.set(
                  entry.objectId,
                  waterAt(weatherState, entry.objectId, event.simulationTime, executing.policy),
                );
            }
            if (event.type === "resource.weather-integrated") {
              const expected =
                boundaryWater.get(event.payload.objectId) ??
                waterAt(
                  weatherState,
                  event.payload.objectId,
                  event.simulationTime,
                  executing.policy,
                );
              boundaryWater.delete(event.payload.objectId);
              if (canonicalSerialize(expected) !== canonicalSerialize(event.payload))
                return `events[${index}].payload`;
            }
            weatherState = reduceOnce(weatherState, event);
          }
        }
        const stages = new Map(
          initial.ecology?.plants.map((plant) => [plant.objectId, plant.stage]),
        );
        const spoiling = ecologySpoils(executing.policy.ecology);
        // The reducer pins a spoiled quantity to the food held; this catches an omitted one.
        let held = spoiling ? initial : undefined;
        for (const [index, event] of events.entries()) {
          const before = held;
          if (held !== undefined) held = reduceOnce(held, event);
          // A crop whose claim lapsed grows again from its first stage.
          if (
            event.type === "claim.lapsed" &&
            event.payload.place === "plot" &&
            event.payload.standing === "restarts"
          )
            stages.set(event.payload.objectId as ObjectId, 0);
          // A plot planted again within the same command grows from its first stage.
          if (event.type === "plot.planted") stages.set(event.payload.plantId, 0);
          if (event.type !== "growth.stage-changed") continue;
          const plant = executing.policy.ecology?.plants.find(
            (candidate) => candidate.objectId === event.payload.objectId,
          );
          const stage = plant?.stages[event.payload.stageIndex];
          if (stage?.spoils !== true && event.payload.spoiled !== undefined)
            return `events[${index}].payload.spoiled`;
          if (
            stage?.spoils === true &&
            event.payload.spoiled === undefined &&
            (before?.entities.find((entity) => entity.objectId === event.payload.objectId)?.resource
              ?.quantity ?? 0) > 0
          )
            return `events[${index}].payload.spoiled`;
          if (
            !plant?.stages.some((candidate) => candidate.yield !== undefined) &&
            event.payload.yield === undefined
          )
            continue;
          if (
            stage === undefined ||
            event.payload.stageIndex !== (stages.get(event.payload.objectId) ?? -1) + 1 ||
            stage.name !== event.payload.stageName ||
            stage.yield?.quantity !== event.payload.yield?.quantity
          )
            return `events[${index}].payload.yield`;
          stages.set(event.payload.objectId, event.payload.stageIndex);
        }
        return undefined;
      },
    }),
    preconditions.register({
      name: WELLBEING_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => wellbeingDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: WELLBEING_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state }) =>
        executing.policy === undefined ? undefined : wellbeingDisagreement(executing.policy, state),
    }),
    preconditions.register({
      name: LIFECYCLE_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => lifecycleDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: LIFECYCLE_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state }) =>
        executing.policy === undefined ? undefined : lifecycleDisagreement(executing.policy, state),
    }),
    invariants.register({
      name: "lifecycle.successor-distinct",
      version: 1,
      readsPolicy: false,
      check: ({ state, events }) => {
        const index = events.findIndex(
          (event) =>
            event.type === "lifecycle.successor-intended" &&
            (event.payload.successorId === event.payload.objectId ||
              executing.place?.elsewhere.holds(event.payload.successorId) === true ||
              state.entities.some((entity) => entity.objectId === event.payload.successorId)),
        );
        return index < 0 ? undefined : `events[${index}].payload.successorId`;
      },
    }),
    preconditions.register({
      name: PLAN_MATCHES_ACTION_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => utilityPlanDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: PLAN_MATCHES_ACTION_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state }) =>
        executing.policy === undefined
          ? undefined
          : utilityPlanDisagreement(executing.policy, state),
    }),
    preconditions.register({
      name: FIRST_DUE_CHECK,
      version: 1,
      commands: ["world.decision"],
      check: ({ input }) => {
        const scheduled = (input.input as { scheduled?: ScheduledKernelInput }).scheduled;
        const first = decisionsOf(createScheduleQueue(input.schedules))[0];
        return first !== undefined && scheduled !== undefined && first.id === scheduled.scheduleId
          ? undefined
          : "input.scheduled.scheduleId";
      },
    }),
    preconditions.register({
      name: "world.entity-budget-and-pinned-archetypes",
      version: 1,
      readsPolicy: false,
      check: ({ state, input }) => {
        // Whoever comes back to a place that filled up meanwhile is taken in all the same, and it must
        // go on. What enters a place or is made there is held to the limit as it comes.
        if (state.place === undefined && state.entities.length > WORLD_MAX_THINGS)
          return "state.entities";
        const index = state.entities.findIndex(
          (entity) =>
            !input.pack.pack.archetypes.includes(entity.archetypeId) &&
            !isBroughtArchetype(entity.archetypeId) &&
            !(entity.archetypeId === PIECE_ARCHETYPE && entity.damage?.piece),
        );
        return index < 0 ? undefined : `state.entities[${index}].archetypeId`;
      },
    }),
    // Report the specific actor refusal when a resident would also fill the last world slot.
    preconditions.register({
      name: "world.actor-limit",
      version: 1,
      commands: ["world.entity.create", "world.portal.create"],
      check: ({ state, command, payload, input }) => {
        const definitions = input.branchAuthoringDefinitions;
        if (!definitions) return undefined;
        let created: { readonly needs?: unknown } | undefined;
        try {
          if (command.type === "world.entity.create")
            created = authoredEntity(state, payload, definitions);
          else {
            const event = authoredPortal(state, payload, definitions, "create");
            created = event.type === "object.created" ? event.payload.object : undefined;
          }
        } catch {
          return undefined; // The command refuses a malformed payload itself.
        }
        if (created?.needs === undefined) return undefined;
        // A pending birth adds a lifecycle entry, one per actor, so it keeps its slot here too.
        return actorCount(state) + gestatingCount(state) >= LIFECYCLE_MAX_ENTRIES
          ? "state.entities"
          : undefined;
      },
    }),
    preconditions.register({
      name: "world.entity-limit",
      version: 1,
      commands: [
        "object.create",
        "world.entity.create",
        "world.portal.create",
        "amount.divide",
        "amount.single",
        "amount.make",
      ],
      check: ({ state, command, payload }) => {
        // A portal on an existing host adds no entity.
        if (
          command.type === "world.portal.create" &&
          state.entities.some((entity) => entity.objectId === (payload as { id: unknown }).id)
        )
          return undefined;
        // Pending births keep their room, so no creation strands the world past its bound.
        return thingsInWorld(state) + gestatingCount(state) >= WORLD_MAX_THINGS
          ? "state.entities"
          : undefined;
      },
    }),
    // However an actor is made, no command leaves more than `world.advance`'s event budget covers.
    invariants.register({
      name: "world.actor-bound",
      version: 1,
      readsPolicy: false,
      // Whoever comes back to a place that filled up meanwhile is taken in all the same.
      check: ({ state }) => (actorCount(state) > livesKept(state) ? "state.entities" : undefined),
    }),
    preconditions.register({
      name: "world.need-remainders-within-denominator",
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => {
        const interval = input.pack.pack.policy.decisionIntervalMs;
        const index = state.entities.findIndex(
          (entity) =>
            entity.needs !== undefined &&
            (entity.needs.hungerRemainder >= interval ||
              entity.needs.wetnessRemainder >= interval * WETNESS_SCALE),
        );
        return index < 0 ? undefined : `state.entities[${index}].needs`;
      },
    }),
    invariants.register({
      name: "world.state-valid",
      version: 1,
      readsPolicy: false,
      check: ({ state }) => {
        try {
          validateWorldState(state);
          return undefined;
        } catch {
          return "state";
        }
      },
    }),
    invariants.register({
      name: "world.revision-counts-events",
      version: 1,
      readsPolicy: false,
      check: ({ initial, state, events }) =>
        state.revision === initial.revision + BigInt(events.length) ? undefined : "state.revision",
    }),
    invariants.register({
      name: "world.simulation-time-monotonic",
      version: 1,
      readsPolicy: false,
      check: ({ initial, state }) =>
        state.simulationTime >= initial.simulationTime ? undefined : "state.simulationTime",
    }),
    // Needs are integrated lazily, so an act's state may hold them behind its clock, never ahead.
    // A world with no behaviour policy runs no acts: at its birth and restart they must be up to it.
    invariants.register({
      name: "world.needs-integrated-through-now",
      version: 1,
      readsPolicy: false,
      check: ({ state }) => {
        const index = state.entities.findIndex(
          (entity) =>
            entity.needs !== undefined &&
            (entity.needs.integratedAt > state.simulationTime ||
              (executing.actless && entity.needs.integratedAt < state.simulationTime) ||
              entity.needs.hungerRemainder < 0n ||
              entity.needs.wetnessRemainder < 0n),
        );
        return index < 0 ? undefined : `state.entities[${index}].needs`;
      },
    }),
  ];
  return results.find((result) => !result.ok) ?? { ok: true };
}
