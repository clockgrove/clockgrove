import type { PerceptionModality } from "./cognitive-events.js";

export interface PerceptionDescriptionInput {
  readonly type: string;
  readonly modality: PerceptionModality;
  readonly detailLevel: "full" | "reduced";
  readonly spaceId: string;
  readonly actorId?: string | null;
  /** Everyone who did it, when it was one act of several. */
  readonly actorIds?: readonly string[];
  readonly targetId?: string | null;
}

interface DescribedThing {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly proper?: true;
  readonly article?: string;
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
  "place.arrived": "{actor} arrives from another place.",
  "place.returned": "{actor} is back.",
  "lift.carried": "{actor} carry {target} together.",
  "lift.raised": "{actor} lift {target} together.",
  "way.released": "{actor} let go of the way.",
  "lift.set-down": "{actor} set down {target}.",
  "order.told": "{actor} tells {target} what they were sent to say.",
  "resident.took": "{actor} takes {target}.",
  "resident.dropped": "{actor} puts down {target}.",
  "shop.paid": "{actor} buys from {target}.",
  "resident.gave": "{actor} hands over {target}.",
  "order.tried": "{actor} takes {target}.",
};

/** What a player reads of an event the policy has no phrase for: never the engine's word for it. */
const playerPhrases: Readonly<Record<string, string>> = {
  "movement.started": "{actor} sets off.",
  "movement.completed": "{actor} stops.",
  "movement.interrupted": "{actor} stops short.",
  "movement.region-entered": "{actor} moves about.",
  "movement.region-exited": "{actor} moves about.",
  "resource.consumed": "{actor} uses some of {target}.",
};
const plainly = ({ actorId, targetId }: PerceptionDescriptionInput) =>
  actorId
    ? targetId
      ? "{actor} does something with {target}."
      : "{actor} does something."
    : targetId
      ? "Something happens to {target}."
      : "Something changes here.";

/** A name as its author has it read in a sentence. */
const reading = ({ name, article }: DescribedThing) =>
  article === undefined ? name : `${article} ${name}`;

/** Several people by name, each visitor the policy does not name as a visitor: "Ada, Jo and a visitor". */
function together(policy: PerceptionDescriptionPolicy | undefined, ids: readonly string[]): string {
  const names = ids.flatMap((one) => {
    const person = policy?.entities.find(({ id }) => id === one);
    return person ? [reading(person)] : [];
  });
  const visitors = ids.length - names.length;
  if (visitors > 0) names.push(visitors === 1 ? "a visitor" : `${visitors} visitors`);
  const last = names.pop()!;
  const said = names.length === 0 ? last : `${names.join(", ")} and ${last}`;
  return said.charAt(0).toUpperCase() + said.slice(1);
}

/** Supply the final detail level after applying the reader's privacy ceiling. */
export function describePerception(
  policy: PerceptionDescriptionPolicy | undefined,
  event: PerceptionDescriptionInput,
  /** Whether a player reads it, rather than an owner or a resident's memory. */
  forPlayer = false,
): string {
  if (event.detailLevel !== "full") return reduced[event.modality];
  const several = event.actorIds && together(policy, event.actorIds);
  const actor = policy?.entities.find(({ id }) => id === event.actorId);
  const target = policy?.entities.find(({ id }) => id === event.targetId);
  const space = policy?.spaces.find(({ id }) => id === event.spaceId);
  // An authored phrase writes its own articles; the world's own sentences read the names' own.
  const authored = policy?.eventPhrasing?.find(({ type }) => type === event.type)?.text;
  const phrase =
    authored ??
    (Object.hasOwn(characterPhrases, event.type) ? characterPhrases[event.type] : undefined) ??
    (forPlayer
      ? Object.hasOwn(playerPhrases, event.type)
        ? playerPhrases[event.type]
        : plainly(event)
      : undefined);
  const named = (thing: DescribedThing) => (authored === undefined ? reading(thing) : thing.name);
  const subject = actor && named(actor);
  const fields: Record<string, string> = {
    actor:
      several ??
      (subject === undefined
        ? "Someone"
        : authored === undefined && actor?.article !== undefined
          ? subject.charAt(0).toUpperCase() + subject.slice(1)
          : subject),
    target: target ? named(target) : "something",
    space: space ? named(space) : "somewhere",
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
