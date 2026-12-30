import { type Holder, personaHolder, sameHolder, type WorldEvent } from "@clockgrove/domain";

type Together = Extract<
  WorldEvent,
  {
    type:
      | "lift.asked"
      | "lift.answered"
      | "lift.raised"
      | "lift.carried"
      | "lift.set-down"
      | "way.released"
      | "person.learned";
  }
>;

const TOGETHER: ReadonlySet<string> = new Set<Together["type"]>([
  "lift.asked",
  "lift.answered",
  "lift.raised",
  "lift.carried",
  "lift.set-down",
  "way.released",
  "person.learned",
]);

export const isTogether = (event: WorldEvent | undefined): event is Together =>
  event !== undefined && TOGETHER.has(event.type);

interface Onlooker {
  readonly visible: (person: Holder) => boolean;
  readonly invitedBy: Holder | undefined;
  readonly player: (id: string) => string;
  readonly personaId: Parameters<typeof personaHolder>[0];
  readonly spaceId: string;
  /** A character or thing as this visitor's senses show it. */
  readonly nameOf: (objectId: string, initial?: boolean) => string | undefined;
  readonly knowHow: (id: string) => string | undefined;
  /** Whether the thing it happened to is in this visitor's room. */
  readonly here: (objectId: string) => boolean;
}

/** "you", "Ada and you", "Ada, Bo and Jo". */
const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * One line for what people did together or told each other, as one visitor perceives it: a lift, a
 * crossing with it and its end are each one act by all who did it. `social` is said to them alone.
 */
export function describeTogether(
  { type, payload }: Together,
  { personaId, spaceId, player, nameOf, knowHow, here, visible, invitedBy }: Onlooker,
):
  | {
      readonly text: string;
      readonly modality: "sight" | "social";
      /** Everyone the line names but whoever reads it. */
      readonly people: readonly Holder[];
    }
  | undefined {
  const self = personaHolder(personaId);
  const isSelf = (one: Holder) => sameHolder(one, self);
  const name = (one: Holder, initial = false) =>
    isSelf(one)
      ? initial
        ? "You"
        : "you"
      : one.kind === "persona"
        ? player(one.personaId)
        : (nameOf(one.objectId, initial) ?? (initial ? "Someone" : "someone"));
  // Whoever reads it comes first of them all.
  const all = (people: readonly Holder[], initial = false) =>
    listed(
      [...people.filter(isSelf), ...people.filter((one) => !isSelf(one))].map((one, at) =>
        name(one, initial && at === 0),
      ),
    );
  const line =
    (modality: "sight" | "social") =>
    (text: string, ...named: readonly Holder[]) => ({
      text,
      modality,
      people: named.filter((one) => !isSelf(one)),
    });
  const seen = line("sight");
  const told = line("social");
  if (type === "way.released") {
    const actor = nameOf(payload.objectId, true);
    if (actor && payload.spaceId === spaceId && here(payload.objectId))
      return seen(`${actor} lets go of ${listed(payload.exits)}.`, {
        kind: "character",
        objectId: payload.objectId,
      });
    return;
  }
  if (type === "person.learned") {
    const { person, knowHow: id, by } = payload;
    return isSelf(person) && by.kind === "taught"
      ? told(`${name(by.teacher, true)} teaches you ${knowHow(id) ?? "something"}.`, by.teacher)
      : undefined;
  }
  const thing = nameOf(payload.objectId) ?? "something";
  switch (type) {
    case "lift.asked":
      return isSelf(payload.person)
        ? told(
            `${name(payload.by, true)} asks you to help lift ${thing}. You can accept or decline.`,
            payload.by,
          )
        : !isSelf(payload.by) && visible(payload.by) && visible(payload.person)
          ? seen(
              `${name(payload.by, true)} asks ${name(payload.person)} to help lift ${thing}.`,
              payload.by,
              payload.person,
            )
          : undefined;
    case "lift.answered":
      return payload.others.some(isSelf)
        ? told(
            `${name(payload.person, true)} ${payload.agreed ? "agrees to" : "will not"} help lift ${thing}.`,
            payload.person,
          )
        : invitedBy && !isSelf(payload.person) && visible(invitedBy) && visible(payload.person)
          ? seen(
              `${name(payload.person, true)} ${payload.agreed ? "agrees to" : "will not"} help ${name(invitedBy)} lift ${thing}.`,
              payload.person,
              invitedBy,
            )
          : undefined;
    case "lift.raised":
      return here(payload.objectId)
        ? seen(`${all(payload.bearers, true)} lift ${thing} together.`, ...payload.bearers)
        : undefined;
    case "lift.set-down":
      return here(payload.objectId)
        ? seen(
            `${name(payload.by, true)} ${isSelf(payload.by) ? "let" : "lets"} go of ${thing}, and ${all(payload.bearers)} set it down.`,
            payload.by,
            ...payload.bearers,
          )
        : undefined;
    case "lift.carried": {
      const who = `${all(payload.bearers, true)} carry ${thing}`;
      if (payload.bearers.some(isSelf))
        return seen(`${who} through the way ${payload.exit}.`, ...payload.bearers);
      if (payload.spaceId === spaceId) return seen(`${who} in together.`, ...payload.bearers);
      return payload.fromSpaceId === spaceId
        ? seen(`${who} out together, by the way ${payload.exit}.`, ...payload.bearers)
        : undefined;
    }
  }
}
