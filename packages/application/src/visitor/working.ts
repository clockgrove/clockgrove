import type { Holder } from "@clockgrove/domain";
import { tiredDenial, workDone, workedOut } from "@clockgrove/kernel";
import { refused, type VisitorAct } from "./act.js";
import { causedEvents, followed } from "./causing.js";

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
  const done = [...(use?.use === "consume" ? [] : workDone(policy, state, person)), ...learned];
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
