import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import type { VisitorMap } from "../visitor/map.js";
import { livingActorsOf } from "./things.js";

type Dangers = NonNullable<VisitorMap["playerNeeds"]>["dangers"];
type Entry = NonNullable<WorldState["wellbeing"]>["entries"][number];
export interface ExposureChange {
  objectId: ObjectId;
  danger: Entry["danger"] | null;
  dangerWarning?: string;
}

/** The next authored boundary, including entry and exit. Never sample elapsed ticks. */
export function residentDangers(rules: Dangers) {
  if (!rules?.some((d) => d.residents)) return;
  const bySpace = new Map(rules.filter((d) => d.residents).map((d) => [d.spaceId, d]));
  return (state: WorldState, through: SimTimeMs) => {
    const present = new Map(livingActorsOf(state).map((a) => [a.objectId, a.spaceId]));
    let due: { time: SimTimeMs; changes: ExposureChange[] } | undefined;
    for (const { objectId, danger } of state.wellbeing?.entries ?? []) {
      const spaceId = present.get(objectId);
      if (!spaceId) continue;
      const rule = bySpace.get(spaceId);
      if (!rule && !danger) continue;
      const stay = danger?.spaceId === spaceId ? danger : undefined;
      if (rule && stay?.next === null) continue;
      const since = stay?.since ?? state.simulationTime;
      const next = stay?.next ?? 0;
      const warning = rule?.warnings[next];
      const after = stay && rule ? (warning?.afterMs ?? rule.fatalAfterMs) : 0;
      // A rule edit can bring the next boundary into the already integrated past.
      const deadline = (since + BigInt(after)) as SimTimeMs;
      const time = deadline < state.simulationTime ? state.simulationTime : deadline;
      if (time > through || (due && time > due.time)) continue;
      if (!due || time < due.time) due = { time, changes: [] };
      const warns = warning && warning.afterMs === after;
      due.changes.push({
        objectId,
        danger: rule ? { spaceId, since, next: !warning ? null : warns ? next + 1 : next } : null,
        ...(warns && { dangerWarning: warning.text }),
      });
    }
    return due;
  };
}
