import type { EnvironmentPolicy } from "@clockgrove/domain";
import type { VisitorFamily } from "../family.js";
import type { RousingEvent, VisitorMap } from "../map.js";

/**
 * Decision (issue 2166): the longest one wait passes is a day of real length, so the work of one act
 * is bounded. It is also what a clock admits at once (`catchUpCapMs`). A longer sleep is two waits.
 */
export const MAXIMUM_WAIT_MS = 86_400_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** How long to wait: until a time of day, for some minutes, or until something happens. */
export interface VisitorWait {
  /** A phase of the pack's day, `morning`, or a time as `HH:MM`. */
  readonly until?: string;
  readonly minutes?: number;
}

const refusal = (code: string, reason: string) => ({ ok: false, code, reason }) as const;

/** When `offset`, a time of the pack's day, comes next after `now`. */
function next(now: bigint, offset: bigint, dayLengthMs: bigint): bigint {
  const today = now - (now % dayLengthMs) + offset;
  return today > now ? today : today + dayLengthMs;
}

/** The time of day `until` names, or `undefined` when the pack's day has none such. */
function timeOfDay(
  phases: NonNullable<EnvironmentPolicy["phases"]>,
  dayLengthMs: bigint,
  until: string,
): bigint | undefined {
  const name = until.trim().toLowerCase();
  const named = phases.find((phase) => phase.name.toLowerCase() === name);
  if (named) return named.startMs;
  if (name === "morning") return phases.find(({ morning }) => morning)?.startMs;
  const [, hours, minutes] = /^(\d{1,2}):([0-5]\d)$/u.exec(name) ?? [];
  if (hours === undefined) return undefined;
  const at = BigInt(Number(hours) * HOUR_MS + Number(minutes) * MINUTE_MS);
  return at < dayLengthMs ? at : undefined;
}

/** When a wait that starts now ends if nothing rouses the visitor first, or why it can't start. */
export function decideVisitorWait(
  { rousing }: Pick<VisitorMap, "rousing">,
  environment: EnvironmentPolicy | undefined,
  now: bigint,
  { until, minutes }: VisitorWait,
) {
  const latest = now + BigInt(MAXIMUM_WAIT_MS);
  if (minutes !== undefined) return { ok: true, until: now + BigInt(minutes * MINUTE_MS) } as const;
  if (until === undefined)
    return rousing?.length
      ? ({ ok: true, until: latest } as const)
      : refusal("nothing-rouses", "Nothing here would rouse you. Say how long to wait.");
  if (!environment?.phases || !environment.dayLengthMs)
    return refusal("no-day", "This world keeps no hours. Say how long to wait.");
  const offset = timeOfDay(environment.phases, environment.dayLengthMs, until);
  if (offset === undefined) {
    const names = environment.phases.map(({ name }) => name).join(", ");
    const alias = environment.phases.some(({ morning }) => morning) ? " morning," : "";
    return refusal("unknown-time", `Name a time as HH:MM,${alias} or one of: ${names}.`);
  }
  const at = next(now, offset, environment.dayLengthMs);
  return at <= latest
    ? ({ ok: true, until: at } as const)
    : refusal("too-long", "That is more than a day away.");
}

/** The first of `events` the pack marks as rousing, with what the visitor is told of it. */
export function firstRousing<
  Event extends {
    readonly type: string;
    readonly payload: unknown;
    readonly simulationTime: bigint;
  },
>(rousing: readonly RousingEvent[], events: readonly Event[]) {
  let first: { readonly event: Event; readonly index: number; readonly text: string } | undefined;
  for (const [index, event] of events.entries()) {
    if (first && first.event.simulationTime <= event.simulationTime) continue;
    const payload = event.payload as Readonly<Record<string, unknown>>;
    const mark = rousing.find(
      ({ event: type, when }) =>
        type === event.type &&
        Object.entries(when ?? {}).every(
          ([field, value]) => String(payload[field]) === String(value),
        ),
    );
    if (mark) first = { event, index, text: mark.text };
  }
  return first;
}

declare module "../family.js" {
  interface VisitorFamilies {
    waiting: true;
  }
}

/** A wait has no length of its own: it takes as long as the visitor says. */
export const waitingFamily: VisitorFamily<"waiting"> = { id: "waiting", lengths: {} };
