import type { WorldState } from "@clockgrove/domain";
import {
  createWorldState,
  recordColdCrossings,
  remainingGifts,
  remainingHolds,
} from "@clockgrove/domain";
import type { StoredEvent } from "../journal-reader.js";
import { PartitionStateIntegrityError } from "../partition-state.js";
import * as listed from "./families.list.js";
import type {
  PerceiveRecorded,
  RecordedVisitorEvent,
  VisitorFactEvent,
  VisitorFamily,
  VisitorFamilyId,
} from "./family.js";

// Every file in families/, as scripts/source-lists.mjs lists them.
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
const byFacts = byType((family) => Object.keys(family.facts ?? {}));

/** The families that answer a command type; none for one that isn't a visitor's. */
export const familiesOf = (command: string) => byCommand.get(command) ?? [];

/** The families that record an event type. */
export const familiesRecording = (event: string) => byEvent.get(event) ?? [];

/** The journal event types visitors' acts record beside the kernel's own. */
export const VISITOR_EVENT_TYPES: readonly string[] = [...byEvent.keys()];

/** The visitor event types a replay folds into the state the kernel's own events made. */
export const VISITOR_REPLAYED_TYPES: readonly string[] = [...byReplay.keys()].sort();

/** The visitor event types whose content perception replay gives beside what rule replay does. */
export const VISITOR_PERCEIVED_TYPES: readonly string[] = [
  ...byType((family) => family.perceivedEvents ?? []).keys(),
].sort();

/** The visitor event types whose facts a world's state holds. */
export const VISITOR_FACT_TYPES: readonly string[] = [...byFacts.keys()].sort();

/** Whether an event of this type changes the world, so a replay folds it (`replayVisitorEvent`). */
export const changesWorld = (event: string) => byReplay.has(event) || byFacts.has(event);

/** The first family's answer; an event none of them knows is a corrupt journal. */
function answered(
  families: readonly VisitorFamily[],
  ask: (family: VisitorFamily) => WorldState | undefined,
): WorldState {
  for (const family of families) {
    const next = ask(family);
    if (next !== undefined) return next;
  }
  throw new PartitionStateIntegrityError("malformed-document");
}

/** Whether an event of this type says something of a visitor's body or of a thing they changed. */
export const recordsFacts = (event: string) => byFacts.has(event);

/** Folds what an event says of its visitor and the thing they changed: the one writer of those rows. */
export function recordVisitorFacts(state: WorldState, event: VisitorFactEvent): WorldState {
  const { type } = event;
  if (!byFacts.has(type)) return state;
  const next = answered(byFacts.get(type)!, (family) => family.facts![type]!(state, event));
  const kept = recordColdCrossings(remainingHolds(state, remainingGifts(state, next)));
  return kept === next ? next : createWorldState(kept);
}

/** Folds one recorded visitor event into the state it left. */
export function replayVisitorEvent(state: WorldState, event: VisitorFactEvent): WorldState {
  const { type, payload } = event;
  if (!changesWorld(type)) throw new PartitionStateIntegrityError("malformed-document");
  const next = byReplay.has(type)
    ? answered(byReplay.get(type)!, (family) => family.replay![type]!(state, payload))
    : state;
  return recordVisitorFacts(next, event);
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
