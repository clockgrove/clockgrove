import type { RowAccessReport } from "../live-world/rows.js";
import type { PlaceSeeds } from "../live-world/world-rows.js";
import type { WorldKernelInput } from "./input.js";

/** Whether an act is a look for due work: a lazy advance, which stops nowhere when nothing is due. */
export function looksForDueWork(input: WorldKernelInput): boolean {
  if (input.input?.kind !== "command" || input.continuation !== undefined) return false;
  const command = input.input.command as { readonly type?: string; readonly payload?: unknown };
  return (
    command?.type === "world.advance" &&
    (command.payload as { readonly lazy?: unknown } | undefined)?.lazy === true
  );
}

/** The report of an act refused before it read any row. */
export const NOTHING_READ: RowAccessReport = Object.freeze({
  reads: Object.freeze([]),
  writes: Object.freeze([]),
});

/** Whether a look found nothing due: time passed, and nothing else happened or was decided. */
export function onlyTimePassed({
  events,
  scheduleMutations,
  decisionDrafts,
  extra,
}: {
  readonly events: readonly { readonly type: string }[];
  readonly scheduleMutations: readonly unknown[];
  readonly decisionDrafts: readonly unknown[];
  readonly extra?: { readonly complete: boolean } | undefined;
}): boolean {
  return (
    events.length === 1 &&
    events[0]!.type === "time.advanced" &&
    scheduleMutations.length === 0 &&
    decisionDrafts.length === 0 &&
    extra?.complete === true
  );
}

/**
 * The acts that read only the things their payload names, in these fields, and those things' place:
 * moving an object within its space, and putting things in and out of containers and using them up.
 */
const ACTS_ON_A_PLACE: ReadonlyMap<string, readonly string[]> = new Map([
  ["object.move_within_space", ["objectId"]],
  ["object.retire", ["objectId"]],
  ["containment.put", ["objectId", "containerId"]],
  ["containment.remove", ["objectId", "containerId"]],
  ["containment.transfer", ["objectId", "fromContainerId", "toContainerId"]],
  ["resource.consume", ["objectId", "consumerId"]],
  ["resource.transfer", ["fromObjectId", "toObjectId"]],
]);

/**
 * The place an act reads (#1964): that of the things it names, for `ACTS_ON_A_PLACE`; and for a look
 * for due work and a change of weather, what time alone changes. A look that finds anything due is
 * run again on the whole state. A pack with declared processes may react anywhere, so its acts run on
 * the whole state.
 */
export function worldScope(input: WorldKernelInput): PlaceSeeds | undefined {
  const stimulus = input.input;
  if (stimulus.kind !== "command") return undefined;
  const command = stimulus.command as unknown as {
    readonly type: string;
    readonly payload: Readonly<Record<string, unknown>>;
  };
  const timed = looksForDueWork(input) || command.type === "world.weather.set";
  const fields = timed ? [] : ACTS_ON_A_PLACE.get(command.type);
  if (fields === undefined) return undefined;
  const policy = input.pack.pack.policy;
  if ((policy.processes?.length ?? 0) > 0) return undefined;
  const things = fields
    .map((name) => command.payload[name])
    .filter((id): id is string => typeof id === "string");
  if (!timed && things.length === 0) return undefined;
  // The decision queue is checked whole, so each thing a scheduled item names is read too.
  const referenced: string[] = [];
  // Whether whoever has something used up is a thing of the world is asked too, and whether a
  // character acting by its own rule still can.
  const sender: unknown = input.attribution.effectiveActorId;
  if ((command.type === "resource.consume" || input.byCharacter) && typeof sender === "string")
    referenced.push(sender);
  for (const item of Array.isArray(input.schedules)
    ? (input.schedules as readonly unknown[])
    : []) {
    const payload =
      typeof item === "object" && item !== null
        ? (item as { readonly payload?: { readonly objectId?: unknown } | null }).payload
        : undefined;
    if (typeof payload?.objectId === "string") referenced.push(payload.objectId);
  }
  // Confrontations are checked whole with each act: each origin, and each place an outcome sends
  // someone to, is read too. Their actors are read with every actor.
  for (const declaration of policy.confrontations ?? []) {
    referenced.push(declaration.at);
    for (const outcome of Object.values(declaration.outcomes))
      referenced.push(outcome.playerTo, outcome.residentTo);
  }
  return { things, referenced, ...(timed ? { timed: true as const } : {}) };
}
