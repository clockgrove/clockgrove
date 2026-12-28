import { visitorMatches } from "@clockgrove/kernel";
import type { GuestLook } from "./family.js";

/** Resolve people from the authorised roster before the membership lookup. Character
 * operands stay as supplied so the locked act can still ask which one. */
export function recipientOf({ things, people }: Pick<GuestLook, "things" | "people">, id: string) {
  const persons = visitorMatches(people, id);
  if (persons.length === 1) return { kind: "persona", personaId: persons[0]!.id };
  return visitorMatches(things, id).length
    ? { kind: "character", objectId: id }
    : { kind: "persona", personaId: id };
}
