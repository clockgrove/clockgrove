import { ContractDecodeError, decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import {
  actingHolder,
  decideReading,
  decideTeaching,
  hasLessons,
  hasReadingLessons,
  isSightless,
  knownTo,
  personName,
  resolveVisitorTarget,
  visitorDark,
} from "@clockgrove/kernel";
import { refused } from "../act.js";
import { recordTold } from "../bearing.js";
import { VISITOR_COMMONS } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { findPerson, othersIn } from "../finding.js";
import { actThing } from "../handling.js";
import { lessonResults } from "../lesson-results.js";
import { offer, offersFrom } from "../offers.js";
import { decodeAction, holdsOnly, isRecord, joined, textsIn } from "../reading.js";

type KnowingAction =
  | { readonly kind: "teach"; readonly knowHow: string; readonly to: string }
  | { readonly kind: "read"; readonly objectId: ObjectId };

declare module "../family.js" {
  interface VisitorFamilies {
    knowing: { readonly knowing: KnowingAction };
  }
}

const FIELDS = { teach: ["knowHow", "to"], read: ["objectId"] } as const;

export const knowingFamily: VisitorFamily<"knowing"> = {
  id: "knowing",
  commands: [VISITOR_COMMONS],
  events: [],
  decode({ payload }) {
    const { action } = payload;
    if (!holdsOnly(payload, "action") || !isRecord(action)) return undefined;
    if (action.kind !== "teach" && action.kind !== "read") return undefined;
    const knowing = decodeAction<KnowingAction>(
      FIELDS,
      action,
      (_, value) => typeof value === "string" && value.length > 0 && value.length <= 512,
    );
    if (!knowing) throw new ContractDecodeError("command.payload.action", "expected a thing known");
    return joined({
      knowing:
        knowing.kind === "read"
          ? { kind: "read", objectId: decodeOpaqueId(knowing.objectId, "ObjectId") }
          : knowing,
    });
  },
  offers: offersFrom((scene) => {
    const { act, policy, state, things } = scene;
    if (!hasLessons(policy)) return [];
    const self = actingHolder(act);
    const teacher = { person: self, spaceId: act.spaceId, canShow: () => lit };
    const lit = !visitorDark(policy, act.spaceId, state, act.senses);
    const reading = lit && !isSightless(policy) && hasReadingLessons(policy);
    return [
      ...knownTo(policy, state, self).flatMap(({ id: knowHow, name }) =>
        othersIn(scene).flatMap((other) =>
          decideTeaching(policy, state, teacher, knowHow, other.person).ok
            ? [
                offer(
                  { kind: "teach", knowHow, to: other.id },
                  `teach ${other.name} ${name}`,
                  VISITOR_COMMONS,
                  { action: { kind: "teach", knowHow, to: other.id } },
                ),
              ]
            : [],
        ),
      ),
      ...things.flatMap(({ id, name }) =>
        reading
          ? [
              offer({ kind: "read", objectId: id }, `read ${name}`, VISITOR_COMMONS, {
                action: { kind: "read", objectId: id },
              }),
            ]
          : [],
      ),
    ];
  }),
  reads({ payload }) {
    const named = [...textsIn(payload)];
    return { named, personas: named };
  },
  run(act, { knowing }) {
    const { policy, state, current, spaceId, senses } = act;
    const self = actingHolder(act);
    if (knowing.kind === "read") {
      if (visitorDark(policy, spaceId, state, senses))
        return refused({ code: "too-dark", reason: "It is too dark to read." });
      const found = resolveVisitorTarget(policy, current, act, knowing.objectId);
      if (!found.ok) return refused(found);
      const read = decideReading(policy, state, self, found.objectId);
      if (!read.ok) return refused(read);
      return recordTold(act, read.events, {
        receipt: {
          actText: lessonResults.read(actThing(act, found.objectId), read.learned),
          learned: read.learned.map(({ id }) => id),
        },
      });
    }
    const learner = findPerson(act, knowing.to);
    if (!learner) return refused({ code: "not-present", reason: "That person is not here." });
    const who = learner.kind === "character" ? personName(policy, learner.objectId) : undefined;
    const taught = decideTeaching(
      policy,
      state,
      { person: self, spaceId, canShow: () => !visitorDark(policy, spaceId, state, senses) },
      knowing.knowHow,
      learner,
      who,
    );
    return taught.ok
      ? recordTold(act, taught.events, {
          receipt: { actText: lessonResults.teach(taught.name, who) },
        })
      : refused(taught);
  },
};
