import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import { type VisitorIdentity, visitorKey } from "@clockgrove/domain";
import type { TimelineClockPolicy } from "./timeline-clock.js";

/** Standing word and one outstanding request per visitor. Omission means no permission. */
export interface SkipChoice extends VisitorIdentity {
  readonly allowed: boolean;
  readonly until?: bigint;
  readonly requestId?: string;
}

export function decodeSkip(value: unknown, now: bigint): SkipChoice[] {
  const bad = () => new ContractDecodeError("clockPolicy.skip", "invalid skip choices");
  if (!Array.isArray(value)) throw bad();
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw bad();
    const { principalId, worldMembershipId, personaId, allowed, until, requestId, ...extra } =
      entry as Record<string, unknown>;
    if (
      Object.keys(extra).length ||
      typeof allowed !== "boolean" ||
      (requestId !== undefined && (typeof requestId !== "string" || until === undefined)) ||
      (until === undefined ? !allowed : typeof until !== "bigint" || until <= now)
    )
      throw bad();
    const player = {
      principalId: decodeOpaqueId(principalId, "PrincipalId"),
      worldMembershipId: decodeOpaqueId(worldMembershipId, "WorldMembershipId"),
      personaId: decodeOpaqueId(personaId, "WorldPersonaId"),
    };
    const key = visitorKey(player);
    if (seen.has(key)) throw bad();
    seen.add(key);
    return {
      ...player,
      allowed,
      ...(typeof requestId === "string" && { requestId }),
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

/** Only the acting visitor withdraws their request. Elapsed time can also reach an end. */
export function cancelWaits(
  clock: TimelineClockPolicy,
  player: VisitorIdentity,
): TimelineClockPolicy {
  const key = visitorKey(player);
  const spent = (vote: SkipChoice) =>
    vote.until !== undefined && (vote.until <= clock.simulationAnchor || visitorKey(vote) === key);
  if (!clock.skip?.some(spent)) return clock;
  return updated(
    clock,
    clock.skip.flatMap<SkipChoice>((vote) => {
      if (!spent(vote)) return [vote];
      const { until: _end, requestId: _id, ...standing } = vote;
      return standing.allowed ? [standing] : [];
    }),
  );
}

/** Whoever left for good asks for nothing and permits nothing any more. */
export function forgetChoices(clock: TimelineClockPolicy, principalId: string) {
  if (!clock.skip?.some((vote) => vote.principalId === principalId)) return clock;
  return updated(
    clock,
    clock.skip.filter((vote) => vote.principalId !== principalId),
  );
}

/** A permission change alone never proposes a destination. It can release an existing request. */
export function proposeSkip(
  clock: TimelineClockPolicy,
  listeners: readonly VisitorIdentity[] | undefined,
  { principalId, worldMembershipId, personaId }: VisitorIdentity,
  choice: boolean | bigint,
  requestId?: string,
) {
  const player = { principalId, worldMembershipId, personaId };
  const key = visitorKey(player);
  const choices = new Map(clock.skip?.map((item) => [visitorKey(item), item]));
  const allowed = typeof choice === "boolean" ? choice : (choices.get(key)?.allowed ?? false);
  if (choice === false) choices.delete(key);
  else
    choices.set(key, {
      ...player,
      allowed,
      ...(typeof choice === "bigint" && { until: choice, ...(requestId && { requestId }) }),
    });
  const next = updated(clock, Array.from(choices.values()));
  const pending = { ...next, version: clock.version + 1n };
  if (!listeners) throw new TypeError("placed visitors unavailable");
  // A joining visitor may not yet be in the locked roster.
  return { pending, ...resolveSkip(next, [...listeners, player]) };
}

/** Use the roster after this command, even when the last blocker just left. */
export function resolveSkip(clock: TimelineClockPolicy, roster: readonly VisitorIdentity[]) {
  if (!clock.skip?.some(({ until }) => until !== undefined)) return {};
  const choices = new Map(clock.skip.map((item) => [visitorKey(item), item]));
  const players = new Map(roster.map((player) => [visitorKey(player), player.personaId]));
  const waitingFor: string[] = [];
  const resting: SkipChoice[] = [];
  let end: bigint | undefined;
  for (const [key, personaId] of players) {
    const vote = choices.get(key);
    if (!vote) waitingFor.push(personaId);
    else if (vote.until !== undefined) {
      resting.push(vote);
      if (end === undefined || vote.until < end) end = vote.until;
    }
  }
  if (end === undefined || waitingFor.length) return { waitingFor };
  // All requests are spent together, even if a rousing event interrupts the skip.
  const standing = clock.skip.flatMap(({ until: _end, requestId: _id, ...vote }) =>
    vote.allowed ? [vote] : [],
  );
  return { ready: updated(clock, standing), end, resting };
}
