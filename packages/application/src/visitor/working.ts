import {
  amountKind,
  findEntity,
  type Holder,
  personaHolder,
  personIn,
  type VisitorIdentity,
} from "@clockgrove/domain";
import {
  actingHolder,
  playerTiredness,
  practised,
  rested,
  tiredDenial,
  visitorBodySenses,
  visitorFact,
  visitorsOf,
  workDone,
  workedOut,
} from "@clockgrove/kernel";
import type { ControlRecord } from "../world-command/record.js";
import { refused, type VisitorAct } from "./act.js";
import { causedEvents, followed } from "./causing.js";
import { isRecord } from "./reading.js";

/** The refusal of work by someone who can do no more of it now. */
export function tooTired({ policy, state }: VisitorAct, person: Holder) {
  const denied = tiredDenial(policy, state, person);
  return denied && refused(denied);
}

/**
 * The act as work `person` does: once it commits they are the more tired by it, and know what
 * `use` works out. Eating or drinking a thing is no work, though it may teach something.
 */
export function worked(
  act: VisitorAct,
  person: Holder,
  use?: { readonly targetId: string; readonly use: string },
): VisitorAct {
  const { policy, state } = act;
  const learned = use ? workedOut(policy, state, person, use.use, use.targetId) : [];
  let work = use?.use === "consume" ? [] : workDone(policy, state, person);
  if (use?.use === "consume" && playerTiredness(policy, state, person)?.easeOnEat) {
    const kind = findEntity(state.entities, use.targetId)?.resource?.kind;
    if (
      kind === "food" ||
      amountKind(act.behavior.policy, kind)?.food ||
      visitorFact(act.installed, use.targetId, "food")
    )
      work = rested(policy, state, person, "food");
  }
  const done = [...work, ...learned];
  if (done.length === 0) return act;
  return {
    ...act,
    append(type, payload, record = {}) {
      const made = record.changed ?? record.movement?.next;
      if (made === undefined) return act.append(type, payload, record);
      const caused = causedEvents(act, made, done);
      return act.append(type, payload, {
        ...record,
        lifecycle: [...(record.lifecycle ?? []), ...caused],
        changed: followed(made, caused),
        remaining: record.remaining ?? act.locked.document.schedules,
        ...(learned.length > 0 && {
          receipt: {
            ...record.receipt,
            learned: learned.map(({ payload: { knowHow } }) => knowHow),
          },
        }),
      });
    },
  };
}

/** Extend only a family's accepted record. Use its resulting state so an earlier lesson wins. */
export function afterPractice(
  act: VisitorAct,
  command: { type: string; payload: unknown },
  kind: string,
  record: ControlRecord = {},
): ControlRecord {
  const { policy } = act;
  // A referee choosing the next command has not performed it.
  if (record.receipt?.chosen) return record;
  // Asking to wait is practice even before the group agrees. Permission alone isn't.
  if (command.type === "visitor.wait" && record.receipt?.allowSkip !== undefined) return record;
  const person = actingHolder(act);
  const made = record.changed ?? record.movement?.next ?? act.state;
  if (!personIn(made, person)) return record;
  const { action, use } = isRecord(command.payload) ? command.payload : {};
  const specific = isRecord(action) && typeof action.kind === "string" ? action.kind : undefined;
  // An asked action belongs to the character. The visitor practises asking.
  const kinds = [kind];
  if (specific && command.type !== "visitor.ask") kinds.push(specific);
  if (command.type === "visitor.use" && typeof use === "string") kinds.push(use);
  const learned = practised(policy, made, person, kinds);
  const relief =
    command.type === "visitor.care" && specific === "eat"
      ? rested(policy, made, person, "food")
      : [];
  if (!learned.length && !relief.length) return record;
  const events = causedEvents(act, made, [...relief, ...learned]);
  const earlier = record.receipt?.learned;
  return {
    ...record,
    changed: followed(made, events),
    lifecycle: [...(record.lifecycle ?? []), ...events],
    ...(learned.length && {
      receipt: {
        ...record.receipt,
        learned: [
          ...(Array.isArray(earlier) ? earlier : []),
          ...learned.map((e) => e.payload.knowHow),
        ],
      },
    }),
  };
}

/** Only the actor's own hearing can teach them what their act did. */
export function soundPractice(act: VisitorAct): NonNullable<ControlRecord["onHearing"]> {
  return (state, heard) => {
    const person = actingHolder(act);
    if (!visitorBodySenses(act.policy).includes("hearing") || !personIn(state, person)) return [];
    return causedEvents(act, state, practised(act.policy, state, person, [], heard));
  };
}

/** Only the requests spent by a released skip can give warm rest. */
export function afterRest(
  act: VisitorAct,
  resting: readonly VisitorIdentity[] | undefined,
  record: ControlRecord = {},
): ControlRecord {
  if (!resting) return record;
  const state = record.changed ?? record.movement?.next ?? act.state;
  const visitors = visitorsOf(state);
  const people = new Set(
    resting.flatMap((choice) => {
      const warm = playerTiredness(act.policy, state, personaHolder(choice.personaId))?.warm;
      const room = visitors.body(choice)?.spaceId;
      return room && warm?.includes(room) ? [choice.personaId] : [];
    }),
  );
  const relief = [...people].flatMap((id) => rested(act.policy, state, personaHolder(id), "warm"));
  if (!relief.length) return record;
  const events = causedEvents(act, state, relief);
  return {
    ...record,
    lifecycle: [...(record.lifecycle ?? []), ...events],
    changed: followed(state, events),
  };
}
