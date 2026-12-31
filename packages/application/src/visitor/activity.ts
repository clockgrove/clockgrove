import {
  createWorldState,
  personOf,
  samePerson,
  type VisitorActivityFact,
  visitorActivityFact,
  visitorKey,
  type WorldState,
} from "@clockgrove/domain";
import type { GameWorld } from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../partition-state.js";
import type { VisitorAct } from "./act.js";

export function activityOf(
  act: VisitorAct,
  state: WorldState,
  evidence: NonNullable<GameWorld["evidence"]>,
): VisitorActivityFact[] {
  const names = new Set(act.policy.commons?.terms?.flatMap((term) => term.acts?.names ?? []));
  const at = act.state.simulationTime;
  const length = act.behavior.policy.environment?.dayLengthMs;
  return (state.visitors ?? []).flatMap((body) => {
    const self = samePerson(body, act);
    const acts = evidence.flatMap((fact) =>
      fact.is === "acted" && samePerson(body, fact) ? [fact.act] : [],
    );
    if (!self && !acts.length) return [];
    const roles = self
      ? act.request.authorityDecision.inputs.roles
      : (act.locked.visitorRoles?.[visitorKey(body)] ?? body.activity?.roles);
    if (!roles) return [];
    return [
      {
        action: "activity" as const,
        ...personOf(body),
        roles: [...roles],
        ...(acts.length && {
          completed: {
            at: String(at),
            ...(length && { day: String(at / length) }),
            acts: acts.filter((name) => names.has(name)),
          },
        }),
      },
    ];
  });
}

export function activityFacts(state: WorldState, payload: unknown) {
  const result = visitorActivityFact.safeParse(payload);
  if (!result.success || !state.visitors?.some((body) => samePerson(body, result.data)))
    throw new PartitionStateIntegrityError("malformed-document");
  const { roles, completed } = result.data;
  const visitors = state.visitors.map((body) => {
    if (!samePerson(body, result.data)) return body;
    const previous = body.activity ?? { days: 0, counts: [] };
    if (!completed) return { ...body, activity: { ...previous, roles } };
    const counts = new Map(previous.counts.map(({ act, count }) => [act, count]));
    for (const act of completed.acts) counts.set(act, (counts.get(act) ?? 0) + 1);
    const lastDay = completed.day === undefined ? undefined : BigInt(completed.day);
    return {
      ...body,
      activity: {
        roles,
        ...(lastDay !== undefined && { lastDay }),
        lastAt: BigInt(completed.at),
        days: previous.days + Number(lastDay !== undefined && body.activity?.lastDay !== lastDay),
        counts: [...counts].map(([act, count]) => ({ act, count })),
      },
    };
  });
  return createWorldState({ ...state, visitors });
}
