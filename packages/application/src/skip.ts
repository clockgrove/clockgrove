import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import type { TimelineClockPolicy } from "./timeline-clock.js";
import type { LockedPartitionState } from "./world-command/types.js";

/** Standing word and one outstanding request per persona. Omission means no permission. */
export interface SkipChoice {
  readonly personaId: string;
  readonly allowed: boolean;
  readonly until?: bigint;
}

export function decodeSkip(value: unknown, now: bigint): SkipChoice[] {
  const bad = () => new ContractDecodeError("clockPolicy.skip", "invalid skip choices");
  if (!Array.isArray(value)) throw bad();
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw bad();
    const { personaId, allowed, until, ...extra } = entry as Record<string, unknown>;
    if (
      Object.keys(extra).length ||
      typeof personaId !== "string" ||
      seen.has(personaId) ||
      typeof allowed !== "boolean" ||
      (until === undefined ? !allowed : typeof until !== "bigint" || until <= now)
    )
      throw bad();
    seen.add(personaId);
    return {
      personaId: decodeOpaqueId(personaId, "WorldPersonaId"),
      allowed,
      ...(typeof until === "bigint" && { until }),
    };
  });
}

function updated(
  { skip: _previous, ...clock }: TimelineClockPolicy,
  choices: SkipChoice[],
): TimelineClockPolicy {
  return choices.length ? { ...clock, skip: choices } : clock;
}

/** Ordinary play supersedes the participants' requests. Time spent playing can also reach an end. */
export function cancelWaits(
  clock: TimelineClockPolicy,
  participants: readonly string[],
): TimelineClockPolicy {
  if (
    !clock.skip?.some(
      ({ until, personaId }) =>
        until !== undefined &&
        (until <= clock.simulationAnchor || participants.includes(personaId)),
    )
  )
    return clock;
  return updated(
    clock,
    clock.skip.flatMap(({ until, personaId, allowed }) => {
      if (
        until !== undefined &&
        until > clock.simulationAnchor &&
        !participants.includes(personaId)
      )
        return [{ personaId, allowed, until }];
      return allowed ? [{ personaId, allowed }] : [];
    }),
  );
}

/** A permission change alone never proposes a destination. It can release an existing request. */
export function proposeSkip(
  clock: TimelineClockPolicy,
  listeners: LockedPartitionState["visitorListeners"],
  personaId: string,
  choice: boolean | bigint,
) {
  const choices = new Map(clock.skip?.map((item) => [item.personaId, item]));
  const allowed = typeof choice === "boolean" ? choice : (choices.get(personaId)?.allowed ?? false);
  if (choice === false) choices.delete(personaId);
  else
    choices.set(personaId, {
      personaId,
      allowed,
      ...(typeof choice === "bigint" && { until: choice }),
    });
  const pending = updated({ ...clock, version: clock.version + 1n }, Array.from(choices.values()));
  if (!Array.from(choices.values()).some((item) => item.until !== undefined)) return { pending };
  if (!listeners) throw new TypeError("placed visitors unavailable");
  const players = new Set([personaId, ...listeners.map((player) => player.personaId)]);
  const waitingFor: string[] = [];
  let end: bigint | undefined;
  for (const player of players) {
    const vote = choices.get(player);
    if (!vote) waitingFor.push(player);
    else if (vote.until !== undefined && (end === undefined || vote.until < end)) end = vote.until;
  }
  if (end === undefined || waitingFor.length) return { pending, waitingFor };
  // All requests are spent together, even if a rousing event interrupts the skip.
  const standing = Array.from(choices.values()).flatMap(({ personaId, allowed }) =>
    allowed ? [{ personaId, allowed }] : [],
  );
  return { pending, ready: updated(clock, standing), end };
}
