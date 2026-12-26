import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import { SPATIAL_MAX_TIME } from "@clockgrove/domain";

/** Only work that can still affect the next act, in simulation milliseconds. */
export interface SharedTime {
  readonly start: bigint;
  readonly busy: readonly BusyEnd[];
}

/** When someone is free again, and the kind of act that keeps them busy until then. */
export interface BusyEnd {
  readonly personaId: string;
  readonly until: bigint;
  readonly act?: string;
}

/**
 * Work can overlap the most recent act that extended the clock. An act covered by
 * that interval spends the participants' time but must leave its start alone.
 * These bounds are accounting only. The physical act already ran at now.
 */
export function shareTime(
  previous: SharedTime | undefined,
  now: bigint,
  length: bigint,
  participants: readonly string[],
): { readonly until: bigint; readonly shared?: SharedTime } {
  const busy = new Map(previous?.busy.map(({ personaId, until }) => [personaId, until]));
  const earliest = previous?.start ?? now;
  let start = earliest;
  for (const persona of participants) {
    const free = busy.get(persona);
    if (free !== undefined && free > start) start = free;
  }
  const end = start + length;
  const finish = end < SPATIAL_MAX_TIME ? end : SPATIAL_MAX_TIME;
  const extendsClock = finish > now;
  const floor = extendsClock ? start : earliest;
  const until = extendsClock ? finish : now;
  if (floor === until) return { until };

  for (const persona of participants) busy.set(persona, finish);
  // Once the start advances, earlier finishes are indistinguishable from absence.
  return {
    until,
    shared: {
      start: floor,
      busy: Array.from(busy).flatMap(([personaId, at]) =>
        at > floor ? [{ personaId, until: at }] : [],
      ),
    },
  };
}

export function decodeSharedTime(value: unknown, anchor?: bigint): SharedTime {
  const bad = () => new ContractDecodeError("clockPolicy.shared", "invalid shared interval");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad();
  const { start, busy, ...rest } = value as Record<string, unknown>;
  if (
    Object.keys(rest).length ||
    typeof start !== "bigint" ||
    start < 0n ||
    (anchor !== undefined && start >= anchor) ||
    !Array.isArray(busy)
  )
    throw bad();

  const seen = new Set<string>();
  let reachesPresent = false;
  const ends = busy.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw bad();
    const { personaId, until, act, ...extra } = entry as Record<string, unknown>;
    if (
      Object.keys(extra).length ||
      typeof personaId !== "string" ||
      seen.has(personaId) ||
      ("act" in entry && (typeof act !== "string" || !act)) ||
      typeof until !== "bigint" ||
      until <= start ||
      (anchor !== undefined && until > anchor)
    )
      throw bad();
    seen.add(personaId);
    if (until === anchor) reachesPresent = true;
    return {
      personaId: decodeOpaqueId(personaId, "WorldPersonaId"),
      until,
      ...(typeof act === "string" && { act }),
    };
  });
  if (!ends.length || (anchor !== undefined && !reachesPresent)) throw bad();
  return { start, busy: ends };
}
