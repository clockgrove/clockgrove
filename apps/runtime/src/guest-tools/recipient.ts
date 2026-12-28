import { visitorMatches } from "@clockgrove/kernel";
import type { GuestLook } from "./family.js";

/** A player alias cannot redirect an exact handle from this look. */
export function namedPersona(look: GuestLook, word: string) {
  if (
    look.things.some(({ id }) => id === word) ||
    look.inventory?.includes(word) ||
    look.place.id === word
  )
    return;
  const people = visitorMatches(look.people, word);
  return people.length === 1 ? people[0] : undefined;
}

/** Resolve people from the authorised roster before the membership lookup. Character
 * operands stay as supplied so the locked act can still ask which one. */
export function recipientOf(look: GuestLook, id: string) {
  const person = namedPersona(look, id);
  if (person) return { kind: "persona", personaId: person.id };
  return visitorMatches(look.things, id).length
    ? { kind: "character", objectId: id }
    : { kind: "persona", personaId: id };
}
