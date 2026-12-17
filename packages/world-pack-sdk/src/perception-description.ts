import type { PerceptionModality } from "@clockgrove/contracts";
import { fail } from "./errors.js";
import type { VisitorPolicy } from "./visitor-policy.js";

export interface PerceptionDescriptionInput {
  readonly type: string;
  readonly modality: PerceptionModality;
  readonly detailLevel: "full" | "reduced";
  readonly spaceId: string;
  readonly actorId?: string | null;
  readonly targetId?: string | null;
}

// Caption limit from the visitor policy contract, checked before expanding repeated fields.
const MAX_DESCRIPTION = 4096;
const token = /\{(actor|target|space|actorDescription|targetDescription|spaceDescription)\}/gu;

export function validatePhrase(phrase: string, path: string): void {
  if (/[{}]/u.test(phrase.replace(token, "")))
    fail("INVALID_POLICY", path, "unknown description field or unmatched brace");
}

const reduced = {
  sight: "You glimpse something moving.",
  sound: "You hear an indistinct noise.",
  smell: "You catch a faint scent.",
  touch: "You feel something briefly.",
  social: "You notice an exchange.",
  system: "You notice a change.",
  interpreted: "You sense something happening.",
} satisfies Record<PerceptionModality, string>;

/** Supply the final detail level after applying the reader's privacy ceiling. */
export function describePerception(
  policy: VisitorPolicy | undefined,
  event: PerceptionDescriptionInput,
): string {
  if (event.detailLevel !== "full") return reduced[event.modality];
  const actor = policy?.entities.find(({ id }) => id === event.actorId);
  const target = policy?.entities.find(({ id }) => id === event.targetId);
  const space = policy?.spaces.find(({ id }) => id === event.spaceId);
  const phrase = policy?.eventPhrasing?.find(({ type }) => type === event.type);
  const fields: Record<string, string> = {
    actor: actor?.name ?? "Someone",
    target: target?.name ?? "something",
    space: space?.name ?? "somewhere",
    actorDescription: actor?.description ?? "Someone",
    targetDescription: target?.description ?? "something",
    spaceDescription: space?.description ?? "somewhere",
  };
  if (phrase) {
    let size = 0;
    let end = 0;
    for (const match of phrase.text.matchAll(token)) {
      size += match.index - end + fields[match[1]!]!.length;
      if (size > MAX_DESCRIPTION) break;
      end = match.index + match[0].length;
    }
    if (size + phrase.text.length - end <= MAX_DESCRIPTION)
      return phrase.text.replace(token, (_, key: string) => fields[key]!);
  }
  const participants = [event.actorId && fields.actor, event.targetId && fields.target].filter(
    Boolean,
  );
  const type = event.type.length < MAX_DESCRIPTION ? event.type.trim() || "An event" : "An event";
  if (
    participants.reduce((size, name) => size + (name?.length ?? 0) + 2, type.length + 1) >
    MAX_DESCRIPTION
  )
    return `${type}.`;
  return participants.length ? `${type}: ${participants.join(", ")}.` : `${type}.`;
}
