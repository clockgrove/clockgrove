import type { ObjectId } from "@clockgrove/contracts";
import {
  dueSurfaceCrossings,
  planSurfaceCrossing,
  planSurfaceInteraction,
  planSurfaceNotices,
  planSurfaceRainSettlement,
  planSurfaceRepair,
  planSurfaceTraffic,
  type SurfaceInteractPayload,
  type SurfaceRepairPayload,
  surfaceRainHold,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { reduceOnce } from "../reducers/world.js";
import { surfaceScope } from "../scopes.js";
import type { WorldActs } from "./acts.js";
import { executing } from "./executing.js";
import type { WorldSemanticEvent } from "./input.js";
import { active } from "./things.js";

/** The events `surface.journaled` checks against the state before them. */
export function surfaceChecked(type: string): boolean {
  return (
    type.startsWith("surface.") ||
    type === "lifecycle.died" ||
    type === "weather.changed" ||
    type === "weather.transitioned" ||
    type === "movement.region-entered"
  );
}

export function surfaceRefusal(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  type: "surface.interact" | "surface.repair",
  payload: SurfaceInteractPayload | SurfaceRepairPayload,
  effectiveActorId: string | undefined,
): { readonly path: string; readonly check: string } | undefined {
  const surfaces = policy.surfaces;
  if (surfaces === undefined) return { path: "payload.zoneId", check: "surface.zone@1" };
  if (type === "surface.repair") {
    const planned = planSurfaceRepair(
      surfaces,
      state,
      payload as SurfaceRepairPayload,
      state.simulationTime,
      policy.environment,
    );
    return planned.ok ? undefined : planned;
  }
  const p = payload as SurfaceInteractPayload;
  const planned = planSurfaceInteraction(
    surfaces,
    state,
    { ...p, actorId: p.actorId as ObjectId },
    state.simulationTime,
    policy.environment,
  );
  if (!planned.ok && planned.check !== "surface.reach@1") return planned;
  const actor = state.entities.find((entry) => entry.objectId === p.actorId);
  if (actor === undefined || !active(actor) || effectiveActorId !== p.actorId)
    return { path: "payload.actorId", check: "surface.actor@1" };
  return planned.ok ? undefined : planned;
}

export function surfaceJournalDisagreement(
  initial: WorldState,
  events: readonly WorldSemanticEvent[],
): string | undefined {
  const surfaces = executing.policy?.surfaces;
  const first = events.findIndex(
    (event) =>
      event.type.startsWith("surface.") ||
      ((event.type === "movement.region-entered" ||
        event.type === "weather.changed" ||
        event.type === "weather.transitioned") &&
        (event.payload.surfaces !== undefined ||
          (event.type === "movement.region-entered" && event.payload.notices !== undefined))),
  );
  if (surfaces === undefined) return first < 0 ? undefined : `events[${first}]`;
  // Only checked events need the state before them: it is the executing call's recorded working
  // state when there is one for that revision, else the replay of the events before it.
  let state = initial;
  let applied = 0;
  for (const [index, event] of events.entries()) {
    if (!surfaceChecked(event.type)) continue;
    try {
      const recorded = executing.surfaceStates?.get(initial.revision + BigInt(index));
      if (recorded !== undefined && index >= applied) {
        state = recorded;
        applied = index;
      }
      for (; applied < index; applied++) {
        try {
          state = reduceOnce(state, events[applied]!);
        } catch {
          return `events[${applied}]`;
        }
      }
      if (event.type === "surface.interacted") {
        const planned = planSurfaceInteraction(
          surfaces,
          state,
          event.payload,
          event.simulationTime,
          executing.policy?.environment,
        );
        if (
          !planned.ok ||
          canonicalSerialize(planned.payload) !== canonicalSerialize(event.payload)
        )
          return `events[${index}]`;
      } else if (event.type === "surface.repaired") {
        const planned = planSurfaceRepair(
          surfaces,
          state,
          event.payload,
          event.simulationTime,
          executing.policy?.environment,
        );
        if (
          !planned.ok ||
          canonicalSerialize(planned.payload) !== canonicalSerialize(event.payload)
        )
          return `events[${index}]`;
      } else if (event.type === "surface.carried-drained") {
        const held = (state.surfaces?.carried ?? [])
          .filter((row) => row.objectId === event.payload.actorId)
          .map(({ channel, amount }) => ({ channel, amount }));
        // The drain follows its actor's death at the same instant (a shelter change may sit between).
        const died = events
          .slice(0, index)
          .some(
            (prior) =>
              prior.type === "lifecycle.died" &&
              prior.simulationTime === event.simulationTime &&
              prior.payload.objectId === event.payload.actorId,
          );
        if (
          held.length === 0 ||
          event.payload.cause !== "died" ||
          canonicalSerialize(held) !== canonicalSerialize(event.payload.removed) ||
          !died
        )
          return `events[${index}]`;
      } else if (event.type === "lifecycle.died") {
        const drained = events
          .slice(index + 1)
          .some(
            (later) =>
              later.type === "surface.carried-drained" &&
              later.simulationTime === event.simulationTime &&
              later.payload.actorId === event.payload.objectId,
          );
        if (
          state.surfaces?.carried.some((row) => row.objectId === event.payload.objectId) === true &&
          !drained
        )
          return `events[${index}]`;
      } else if (event.type === "weather.changed" || event.type === "weather.transitioned") {
        const environment = executing.policy?.environment;
        const changes =
          event.type === "weather.changed"
            ? event.payload.rainIntensity !== state.weather.rainIntensity
            : surfaceRainHold(state, environment) !== undefined;
        const planned = changes
          ? planSurfaceRainSettlement(surfaces, state, event.simulationTime, environment)
          : [];
        if (
          canonicalSerialize(planned.length === 0 ? null : planned) !==
          canonicalSerialize(event.payload.surfaces ?? null)
        )
          return `events[${index}]`;
      } else if (event.type === "movement.region-entered") {
        const planned = planSurfaceTraffic(
          surfaces,
          state,
          event.payload.objectId,
          event.payload.regionId,
          event.simulationTime,
          executing.policy?.environment,
        );
        const notices = planSurfaceNotices(
          surfaces,
          state,
          event.payload.objectId,
          event.payload.regionId,
          event.simulationTime,
          executing.policy?.environment,
        );
        if (
          canonicalSerialize(planned.length === 0 ? null : planned) !==
            canonicalSerialize(event.payload.surfaces ?? null) ||
          canonicalSerialize(notices.length === 0 ? null : notices) !==
            canonicalSerialize(event.payload.notices ?? null)
        )
          return `events[${index}]`;
      } else if (event.type === "surface.band-crossed") {
        const { zoneId, channel } = event.payload;
        const due =
          state.surfaces === undefined
            ? null
            : dueSurfaceCrossings(
                surfaces,
                state.surfaces,
                executing.policy?.environment,
                surfaceRainHold(state, executing.policy?.environment),
              );
        if (
          due?.time !== event.simulationTime ||
          !due.crossings.some((c) => c.zoneId === zoneId && c.channel === channel) ||
          canonicalSerialize(
            planSurfaceCrossing(
              surfaces,
              state.surfaces!,
              zoneId,
              channel,
              event.simulationTime,
              executing.policy?.environment,
              surfaceRainHold(state, executing.policy?.environment),
            ),
          ) !== canonicalSerialize(event.payload)
        )
          return `events[${index}]`;
      }
    } catch {
      return `events[${index}]`;
    }
  }
  return undefined;
}

export const surfaceActs: WorldActs = {
  acts: {
    "surface.interact": {
      scope: surfaceScope,
      emits: ["surface.interacted"],
      run: ({ state, input, payload, emit }) => {
        const p = payload as SurfaceInteractPayload;
        const planned = planSurfaceInteraction(
          input.pack.pack.policy.surfaces!,
          state,
          { ...p, actorId: p.actorId as ObjectId },
          state.simulationTime,
          input.pack.pack.policy.environment,
        );
        if (!planned.ok) throw new RangeError("surface interaction was not validated");
        emit({ type: "surface.interacted", payload: planned.payload });
      },
    },
    "surface.repair": {
      scope: surfaceScope,
      emits: ["surface.repaired"],
      run: ({ state, input, payload, emit }) => {
        const planned = planSurfaceRepair(
          input.pack.pack.policy.surfaces!,
          state,
          payload as SurfaceRepairPayload,
          state.simulationTime,
          input.pack.pack.policy.environment,
        );
        if (!planned.ok) throw new RangeError("surface repair was not validated");
        emit({ type: "surface.repaired", payload: planned.payload });
      },
    },
  },
  checks: [
    {
      order: 20,
      register: ({ registerPre }) =>
        ["surface.zone", "surface.interaction", "surface.actor", "surface.reach"].map((name) =>
          registerPre(name, ({ state, payload, input, command }) => {
            if (command.type !== "surface.interact" && command.type !== "surface.repair")
              return undefined;
            const refused = surfaceRefusal(
              state,
              input.pack.pack.policy,
              command.type,
              payload as SurfaceInteractPayload | SurfaceRepairPayload,
              input.attribution.effectiveActorId,
            );
            return refused?.check === `${name}@1` ? refused.path : undefined;
          }),
        ),
    },
  ],
};
