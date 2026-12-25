import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { decideReply, decideWriting, validSpeechText } from "@clockgrove/kernel";
import { refused } from "../act.js";
import type { VisitorFamily } from "../family.js";
import { holdsOnly, joined, textsIn } from "../reading.js";

export { type MediaMarks, validWriting, WRITING_LENGTH, WRITINGS_MOST } from "@clockgrove/kernel";

/** Writes on a brought photo or recording in hand, and its event. */
export const VISITOR_WRITE = "visitor.write";
export const VISITOR_WRITTEN = "visitor.written";
/** Answers a brought photo or recording with one's own, and its event. */
export const VISITOR_REPLY = "visitor.reply";
export const VISITOR_REPLIED = "visitor.replied";

/** The id the server gives the words of a writing command: 64 hex digits that say nothing of them. */
const WRITING_ID = /^[0-9a-f]{64}$/u;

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
        WRITING_ID.test(writing)
        ? joined({ write: { target, writing } })
        : undefined;
    return holdsOnly(payload, "target", "with") && validSpeechText(own)
      ? joined({ reply: { target, with: own } })
      : undefined;
  },
  reads: ({ payload }) => ({ named: textsIn(payload) }),
  run(act, decided) {
    const { policy, current, personaId, spaceId } = act;
    const marks = act.locked.marks ?? NO_MARKS;
    if ("write" in decided) {
      const { target, writing } = decided.write;
      const on = decideWriting(policy, current, act, target, marks);
      if (!on.ok) return refused(on);
      const { objectId, mediaId } = on;
      const payload: WrittenPayload = {
        objectId,
        mediaId,
        personaId,
        spaceId,
        writingId: writing,
      };
      return act.append(VISITOR_WRITTEN, payload);
    }
    const bringer = (id: ObjectId) =>
      act.locked.brought?.find(({ objectId }) => objectId === id)?.personaId;
    const reply = decideReply(policy, current, act, decided.reply, bringer, marks);
    if (!reply.ok) return refused(reply);
    const { objectId, answers } = reply;
    const payload: RepliedPayload = { objectId, answers, personaId, spaceId };
    return act.append(VISITOR_REPLIED, payload);
  },
};
