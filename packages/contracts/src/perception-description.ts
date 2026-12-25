import type { PerceptionModality } from "./cognitive-events.js";

export interface PerceptionDescriptionInput {
  readonly type: string;
  readonly modality: PerceptionModality;
  readonly detailLevel: "full" | "reduced";
  readonly spaceId: string;
  readonly actorId?: string | null;
  readonly targetId?: string | null;
}

interface DescribedThing {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

/** The parts of a world's visitor policy that a perception description reads. */
export interface PerceptionDescriptionPolicy {
  readonly entities: readonly DescribedThing[];
  readonly spaces: readonly DescribedThing[];
  readonly eventPhrasing?: readonly { readonly type: string; readonly text: string }[];
}

// Caption limit from the visitor policy contract, checked before expanding repeated fields.
const MAX_DESCRIPTION = 4096;
export const PERCEPTION_DESCRIPTION_TOKEN =
  /\{(actor|target|space|actorDescription|targetDescription|spaceDescription)\}/gu;
const token = PERCEPTION_DESCRIPTION_TOKEN;

const reduced = {
  sight: "You glimpse something moving.",
  sound: "You hear an indistinct noise.",
  smell: "You catch a faint scent.",
  touch: "You feel something briefly.",
  social: "You notice an exchange.",
  system: "You notice a change.",
  interpreted: "You sense something happening.",
} satisfies Record<PerceptionModality, string>;

/** What a character does of its own accord, in a world whose policy has no phrase of its own for it. */
const characterPhrases: Readonly<Record<string, string>> = {
  "character.arrived": "{actor} comes in.",
  "character.called": "{actor} calls out.",
  "character.left": "{actor} leaves.",
  "character.turned": "{actor} turns to {target}.",
  "order.told": "{actor} tells {target} what they were sent to say.",
  "order.tried": "{actor} takes {target}.",
};

/** Supply the final detail level after applying the reader's privacy ceiling. */
export function describePerception(
  policy: PerceptionDescriptionPolicy | undefined,
  event: PerceptionDescriptionInput,
): string {
  if (event.detailLevel !== "full") return reduced[event.modality];
  const actor = policy?.entities.find(({ id }) => id === event.actorId);
  const target = policy?.entities.find(({ id }) => id === event.targetId);
  const space = policy?.spaces.find(({ id }) => id === event.spaceId);
  const phrase =
    policy?.eventPhrasing?.find(({ type }) => type === event.type)?.text ??
    (Object.hasOwn(characterPhrases, event.type) ? characterPhrases[event.type] : undefined);
  const fields: Record<string, string> = {
    actor: actor?.name ?? "Someone",
    target: target?.name ?? "something",
    space: space?.name ?? "somewhere",
    actorDescription: actor?.description ?? "Someone",
    targetDescription: target?.description ?? "something",
    spaceDescription: space?.description ?? "somewhere",
  };
  if (phrase !== undefined) {
    let size = 0;
    let end = 0;
    for (const match of phrase.matchAll(token)) {
      size += match.index - end + fields[match[1]!]!.length;
      if (size > MAX_DESCRIPTION) break;
      end = match.index + match[0].length;
    }
    if (size + phrase.length - end <= MAX_DESCRIPTION)
      return phrase.replace(token, (_, key: string) => fields[key]!);
  }
  const type = event.type.length < MAX_DESCRIPTION ? event.type.trim() || "An event" : "An event";
  const actorName = event.actorId ? fields.actor! : "";
  const targetName = event.targetId ? fields.target! : "";
  const neutralActor = event.actorId ? "Someone" : "";
  const neutralTarget = event.targetId ? "something" : "";
  if (!actorName && !targetName) return `${type}.`;
  const choices = [
    [actorName, targetName],
    [actorName, neutralTarget],
    [neutralActor, targetName],
    [neutralActor, neutralTarget],
  ];
  for (const label of [type, "An event"]) {
    for (const pair of choices) {
      const names = pair.filter(Boolean);
      const length = names.reduce((size, name) => size + name.length + 2, label.length + 1);
      if (length <= MAX_DESCRIPTION) return `${label}: ${names.join(", ")}.`;
    }
  }
  return "An event.";
}
