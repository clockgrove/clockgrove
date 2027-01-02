import type { ObjectId } from "@clockgrove/contracts";
import { broughtInHand, broughtInReach } from "../brought-held.js";
import type { VisitorFamily } from "../family.js";

/** What is already written on the brought things here, and which of them already answer another. */
export interface MediaMarks {
  /** How many writings each thing carries. */
  readonly written: ReadonlyMap<string, number>;
  /** The things that answer one still in the world. */
  readonly answering: ReadonlySet<string>;
}

/** Decision: five writings of 280 characters fit beside a thing's own words in one perception (4,000). */
export const WRITINGS_MOST = 5;
export const WRITING_LENGTH = 280;

type InHand = Parameters<typeof broughtInHand>;

/** Whether `text` can be written on a thing: some words, short, and well formed. */
export function validWriting(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.trim() !== "" &&
    // Characters as the database counts them, so an emoji is one.
    [...text].length <= WRITING_LENGTH &&
    !text.includes("\u0000") &&
    text.isWellFormed()
  );
}

/** Writes on a brought photo or recording in the visitor's hands. */
export function decideWriting(
  policy: InHand[0],
  current: InHand[1],
  visitor: InHand[2],
  target: string,
  marks: Pick<MediaMarks, "written">,
) {
  const held = broughtInHand(policy, current, visitor, target);
  if (!held.ok) return held;
  if ((marks.written.get(held.objectId) ?? 0) >= WRITINGS_MOST)
    return {
      ok: false,
      code: "unavailable",
      reason: "There is no room left to write on it.",
    } as const;
  return held;
}

/** Answers a brought thing in reach with the visitor's own, in their hands: each answers one other. */
export function decideReply(
  policy: InHand[0],
  current: InHand[1],
  visitor: InHand[2],
  { target, with: own }: { readonly target: string; readonly with: string },
  /** Who brought a thing. */
  bringer: (objectId: ObjectId) => string | undefined,
  marks: Pick<MediaMarks, "answering">,
) {
  const answer = broughtInHand(policy, current, visitor, own);
  if (!answer.ok) return answer;
  if (bringer(answer.objectId) !== visitor.personaId)
    return {
      ok: false,
      code: "policy-denied",
      reason: "Answer with a photo or recording you brought yourself.",
    } as const;
  const answered = broughtInReach(policy, current, visitor, target);
  if (!answered.ok) return answered;
  if (answered.objectId === answer.objectId)
    return {
      ok: false,
      code: "same-object",
      reason: "It can't answer itself. Choose another.",
    } as const;
  if (marks.answering.has(answer.objectId))
    return { ok: false, code: "unavailable", reason: "It already answers another." } as const;
  return { ok: true, objectId: answer.objectId, answers: answered.objectId } as const;
}

/** What was done to a thing since it was brought, as a sentence. `other`: what kind of thing it is linked to. */
export function markSentence(
  thing: string,
  {
    act,
    who,
    when,
    other,
  }: {
    readonly act: "written" | "torn" | "answers" | "answered";
    readonly who: string;
    readonly when: string;
    readonly other?: string | undefined;
  },
): string {
  const kind = other === undefined ? "another" : `another: ${other}`;
  switch (act) {
    case "written":
      return `${who} wrote on ${thing} on ${when}.`;
    case "torn":
      return `${who} tore up ${thing} on ${when}. Nothing can bring back what it held.`;
    case "answers":
      return `${who} left ${thing} on ${when} as an answer to ${kind}.`;
    case "answered":
      return `${who} answered ${thing} on ${when} with ${kind}.`;
  }
}

declare module "../family.js" {
  interface VisitorFamilies {
    marking: true;
  }
}

export const markingFamily: VisitorFamily<"marking"> = {
  id: "marking",
  // An answer is talk, of a kind.
  timeless: ["reply"],
  lengths: { write: 10_000, reply: 0 },
};
