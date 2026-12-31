import {
  findEntity,
  SPATIAL_MAX_TIME,
  type StandingInstruction,
  type VisitorBody,
  type WorldBehaviorPack,
} from "@clockgrove/domain";
import { canRepeatAct, visitorActLength } from "@clockgrove/kernel";
import type { InstalledVisitorPolicy } from "../visitor/family.js";
import { isRecord } from "../visitor/reading.js";
import { familiesOf } from "../visitor/registered.js";
import { ownDuration, visitorActKind } from "./play-time.js";
import type { LockedPartitionState, WorldCommandAppend } from "./types.js";

type Job = Extract<StandingInstruction, { kind: "work" }>;
type Worker = Pick<VisitorBody, "personaId"> & {
  installed: InstalledVisitorPolicy;
  behavior: WorldBehaviorPack;
  locked: LockedPartitionState;
};

/** Admit only ordinary acts. An instruction cannot carry a control, a confirmation,
 * a second command or a grant its standing membership did not establish. */
export function jobOf(job: Job, { installed, behavior, locked, personaId }: Worker) {
  const { type, payload: fields } = job;
  if (
    [
      "visitor.stand",
      "visitor.try",
      "visitor.referee",
      "visitor.join",
      "visitor.leave",
      "visitor.bring",
      "visitor.withdraw",
    ].includes(type) ||
    "schemaVersion" in fields ||
    "confirmCommandId" in fields
  )
    return;
  const payload = { ...fields, schemaVersion: 1 };
  const kind = visitorActKind(type, payload);
  if (!installed.policy.workActs?.includes(kind) || !canRepeatAct(installed.policy, kind)) return;
  const takes =
    locked.clockPolicy?.time === "play" || kind === "read"
      ? BigInt(visitorActLength(installed.policy, kind))
      : ownDuration(installed.policy, kind, behavior.policy.utility?.work?.turnMs);
  if (!takes) return;
  try {
    const family = familiesOf(type).find((f) => f.decode({ type, payload, installed, personaId }));
    if (
      !family ||
      family.carries ||
      (family.grant && family.grant(type) !== "runtime:world-command")
    )
      return;
  } catch {
    // The ordinary family decoder can reject malformed operands by throwing.
    return;
  }
  return { type, payload, takes };
}

export function nextJob(job: Job, now: bigint, takes: bigint, busy: bigint = now) {
  const end = (busy > now ? busy : now) + takes;
  const until = job.until === undefined ? SPATIAL_MAX_TIME : BigInt(job.until);
  return (end < until ? end : until).toString();
}

export function pressing(body: VisitorBody, { policy }: WorldBehaviorPack) {
  const { needs } = body;
  if (!needs || !policy.wellbeing) return;
  if (needs.health === 0 || needs.health < policy.wellbeing.criticalHealth)
    return "Your health needs urgent attention.";
  if (needs.thirst >= (policy.wellbeing.urgentThirst ?? Infinity))
    return "You are too thirsty to keep working.";
  if (needs.hunger >= (policy.wellbeing.urgentHunger ?? Infinity))
    return "You are too hungry to keep working.";
  return;
}

/** Only inspect supplies the visitor actually drew from, as their own fact
 * records them. Stop on the last measure even if the source refills later. */
export function spentSupply(result: WorldCommandAppend) {
  if (!result.after) return;
  for (const event of result.events) {
    if (event.type !== "visitor.commons" || !isRecord(event.payload)) continue;
    const { fact } = event.payload;
    if (!isRecord(fact)) continue;
    const source =
      fact.action === "plot-harvest"
        ? fact.plantId
        : fact.action === "plot-water" || fact.action === "plot-fill"
          ? fact.fromObjectId
          : undefined;
    if (
      typeof source === "string" &&
      findEntity(result.after.state.entities, source)?.resource?.quantity === 0
    )
      return fact.action === "plot-harvest"
        ? "There is nothing left to harvest."
        : "There is no water left.";
  }
  return;
}
