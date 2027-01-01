import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  actingHolder,
  decideReply,
  decideWriting,
  validSpeechText,
  WRITING_LENGTH,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../act.js";
import { refused } from "../act.js";
import type { VisitorFamily } from "../family.js";
import { thing as actThing } from "../handling.js";
import { offer, offersFrom } from "../offers.js";
import { HELD_WORDS_ID, holdsOnly, joined, textsIn } from "../reading.js";

export { type MediaMarks, validWriting, WRITING_LENGTH, WRITINGS_MOST } from "@clockgrove/kernel";

/** Writes on a brought photo or recording in hand, and its event. */
export const VISITOR_WRITE = "visitor.write";
export const VISITOR_WRITTEN = "visitor.written";
/** Answers a brought photo or recording with one's own, and its event. */
export const VISITOR_REPLY = "visitor.reply";
export const VISITOR_REPLIED = "visitor.replied";

declare module "../family.js" {
  interface VisitorFamilies {
    marking:
      | {
          /** The words are held apart under `writing`: no command or event ever carries them. */
          readonly write: { readonly target: string; readonly writing: string };
        }
      | { readonly reply: { readonly target: string; readonly with: string } };
  }
}

interface Marked {
  readonly objectId: ObjectId;
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
}

/** The `visitor.written` payload: what was written on, by whom, and the id its words are kept under. */
export interface WrittenPayload extends Marked {
  readonly mediaId: string;
  readonly writingId: string;
}

/** The `visitor.replied` payload: the visitor's own thing, and the one it answers. */
export interface RepliedPayload extends Marked {
  readonly answers: ObjectId;
}

const NO_MARKS = { written: new Map<string, number>(), answering: new Set<string>() };

const marksOf = (act: VisitorAct) => act.locked.marks ?? NO_MARKS;

/** Judges an answer to a thing with the visitor's own. */
const replyOf = (act: VisitorAct, reply: Parameters<typeof decideReply>[3]) =>
  decideReply(
    act.policy,
    act.current,
    act,
    reply,
    (id) => act.locked.brought?.find(({ objectId }) => objectId === id)?.personaId,
    marksOf(act),
  );

export const markingFamily: VisitorFamily<"marking"> = {
  id: "marking",
  commands: [VISITOR_REPLY, VISITOR_WRITE],
  events: [VISITOR_REPLIED, VISITOR_WRITTEN],
  decode({ type, payload }) {
    const { target, writing, with: own } = payload;
    if (!validSpeechText(target)) return undefined;
    if (type === VISITOR_WRITE)
      return holdsOnly(payload, "target", "writing") &&
        typeof writing === "string" &&
        HELD_WORDS_ID.test(writing)
        ? joined({ write: { target, writing } })
        : undefined;
    return holdsOnly(payload, "target", "with") && validSpeechText(own)
      ? joined({ reply: { target, with: own } })
      : undefined;
  },
  offers: offersFrom(({ act, things }) => {
    const held = things.filter((thing) => thing.held);
    return [
      // Only where the attempt's own words are kept out of its record: a writing's never go in one.
      ...(act.referee?.words?.held === undefined && actingHolder(act).kind !== "character"
        ? []
        : held
      ).flatMap(({ id, name }) =>
        decideWriting(act.policy, act.current, act, id, marksOf(act)).ok
          ? [
              offer(
                { kind: "write", target: id },
                `write on ${name}`,
                VISITOR_WRITE,
                { target: id },
                {
                  text: {
                    kind: "words",
                    says: "the words they write on it",
                    apart: true,
                    most: WRITING_LENGTH,
                  },
                },
              ),
            ]
          : [],
      ),
      ...held.flatMap((own) =>
        things.flatMap((target) =>
          replyOf(act, { target: target.id, with: own.id }).ok
            ? [
                offer(
                  { kind: "reply", target: target.id, with: own.id },
                  `leave ${own.name} as an answer to ${target.name}`,
                  VISITOR_REPLY,
                  { target: target.id, with: own.id },
                ),
              ]
            : [],
        ),
      ),
    ];
  }),
  reads: ({ payload }) => ({ named: textsIn(payload) }),
  run(act, decided) {
    const { policy, current, personaId, spaceId } = act;
    if ("write" in decided) {
      const { target, writing } = decided.write;
      const on = decideWriting(policy, current, act, target, marksOf(act));
      if (!on.ok) return refused(on);
      const { objectId, mediaId } = on;
      const payload: WrittenPayload = {
        objectId,
        mediaId,
        personaId,
        spaceId,
        writingId: writing,
      };
      return act.append(VISITOR_WRITTEN, payload, {
        receipt: { actText: `You wrote on ${actThing(act, objectId)}.` },
      });
    }
    const reply = replyOf(act, decided.reply);
    if (!reply.ok) return refused(reply);
    const { objectId, answers } = reply;
    const payload: RepliedPayload = { objectId, answers, personaId, spaceId };
    return act.append(VISITOR_REPLIED, payload, {
      receipt: { actText: `You left ${actThing(act, objectId)} as an answer.` },
    });
  },
};
