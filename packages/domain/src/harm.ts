// package-export: *
import type { EventId, ObjectId, SpaceId } from "@clockgrove/contracts";
import { type VisitorBody, type VisitorIdentity, visitorKey } from "./visitor-body.js";
import type { WorldState } from "./world.js";
export type HarmTarget = VisitorIdentity | { readonly objectId: ObjectId };
/** Private journal evidence. Never send actor identity to a witness without recognition. */
export interface HarmChange {
  readonly cause: EventId;
  readonly kind: "blow" | "fall" | "collapse" | "deepWater" | "battle";
  readonly target: HarmTarget;
  readonly spaceId: SpaceId;
  readonly from: number;
  readonly to: number;
  readonly actor?: HarmTarget;
  readonly recognizedActor?: true;
  readonly objectId?: ObjectId;
  readonly gameId?: string;
}

function injured(
  body: VisitorBody,
  change: HarmChange,
  criticalHealth: number,
  at: WorldState["simulationTime"],
) {
  const needs = body.needs!;
  const { cause, from, to: health } = change;
  const critical = from >= criticalHealth && health < criticalHealth;
  const fatal = from > 0 && health === 0;
  const crossing = { entered: true, at };
  return {
    ...body,
    needs: {
      ...needs,
      health,
      ...(health === 0 && { healthRemainder: 0n }),
      ...(!needs.injury?.lasting && {
        injury: {
          cause,
          lasting: false,
          ...(change.kind !== "battle" && {
            sign: change.kind === "deepWater" ? ("immersion" as const) : ("impact" as const),
          }),
        },
      }),
      ...(critical && !needs.illness && { illness: cause }),
      ...((critical || fatal || !needs.injury) && {
        thresholds: {
          ...needs.thresholds,
          ...(!needs.injury && { hurt: crossing }),
          ...(critical && !needs.illness && { ill: crossing }),
          ...(critical && { critical: crossing }),
          ...(fatal && { fatal: crossing }),
        },
      }),
    },
  };
}

/** Apply recorded contacts in order, independently of today's rules or agreement. */
export function replayHarm(
  state: WorldState,
  changes: readonly HarmChange[],
  criticalHealth: number,
) {
  const players = new Map<string, HarmChange[]>();
  const residents = new Map<ObjectId, number>();
  for (const change of changes) {
    if ("objectId" in change.target) residents.set(change.target.objectId, change.to);
    else {
      const key = visitorKey(change.target);
      const hits = players.get(key) ?? [];
      hits.push(change);
      players.set(key, hits);
    }
  }
  const visitors = state.visitors?.map(
    (body) =>
      players
        .get(visitorKey(body))
        ?.reduce(
          (current, change) => injured(current, change, criticalHealth, state.simulationTime),
          body,
        ) ?? body,
  );
  const entries = state.wellbeing?.entries.map((e) => {
    const health = residents.get(e.objectId);
    return health === undefined
      ? e
      : { ...e, health, ...(health === 0 && { healthRemainder: 0n }) };
  });
  return {
    ...state,
    ...(visitors && { visitors }),
    ...(entries && { wellbeing: { entries } }),
  };
}
