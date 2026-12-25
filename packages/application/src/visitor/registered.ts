import type { WorldState } from "@clockgrove/domain";
import type { StoredEvent } from "../journal-reader.js";
import { PartitionStateIntegrityError } from "../partition-state.js";
import * as listed from "./families.js";
import type {
  PerceiveRecorded,
  RecordedVisitorEvent,
  VisitorFamily,
  VisitorFamilyId,
} from "./family.js";

// Fails to compile while a family's file is missing from the list in `families.ts`.
const complete: { readonly [Id in VisitorFamilyId as `${Id}Family`]: VisitorFamily<Id> } = listed;

/** Every listed family, in the order they are asked: by `order`, then by id. */
export const visitorFamilies: readonly VisitorFamily[] = Object.freeze(
  Object.entries(complete)
    .flatMap(([name, family]) => (name.endsWith("Family") ? [family as VisitorFamily] : []))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.id < b.id ? -1 : 1)),
);

function byType(types: (family: VisitorFamily) => readonly string[]) {
  const table = new Map<string, VisitorFamily[]>();
  for (const family of visitorFamilies)
    for (const type of types(family)) table.set(type, [...(table.get(type) ?? []), family]);
  return table as ReadonlyMap<string, readonly VisitorFamily[]>;
}

const byCommand = byType((family) => family.commands);
const byEvent = byType((family) => family.events);
const byReplay = byType((family) => Object.keys(family.replay ?? {}));

/** The families that answer a command type; none for one that isn't a visitor's. */
export const familiesOf = (command: string) => byCommand.get(command) ?? [];

/** The families that record an event type. */
export const familiesRecording = (event: string) => byEvent.get(event) ?? [];

/** The journal event types visitors' acts record beside the kernel's own. */
export const VISITOR_EVENT_TYPES: readonly string[] = [...byEvent.keys()];

/** Whether an event of this type changes the world, so a replay folds it (`replayVisitorEvent`). */
export const changesWorld = (event: string) => byReplay.has(event);

/** Folds one recorded visitor event into the state it left. */
export function replayVisitorEvent(state: WorldState, type: string, payload: unknown): WorldState {
  for (const family of byReplay.get(type) ?? []) {
    const next = family.replay![type]!(state, payload);
    if (next !== undefined) return next;
  }
  throw new PartitionStateIntegrityError("malformed-document");
}

/** The event as command and inspection surfaces carry it: a private one says only its kind. */
export function visitorReceipt(event: StoredEvent): StoredEvent {
  const family = familiesRecording(event.type).find(({ receipt }) => receipt);
  return family?.receipt?.(event) ?? event;
}

/**
 * How a recorded visitor event is perceived after the fact, as the first of the families that record its
 * type to know this one says; `null` leaves the event out whole.
 */
export function recoverVisitorEvent(
  event: RecordedVisitorEvent,
): PerceiveRecorded | null | undefined {
  for (const family of familiesRecording(event.type)) {
    const perceive = family.recover?.(event);
    if (perceive !== undefined) return perceive;
  }
  return undefined;
}
