import { visitorMatches } from "@clockgrove/kernel";
import type { GuestLook } from "./family.js";
import { type Fields, list, message } from "./schema.js";

/** A player alias cannot redirect an exact handle from this look. */
export function namedPersona(look: GuestLook, word: string) {
  if (
    look.things.some(({ id }) => id === word) ||
    look.inventory?.includes(word) ||
    list(look.carried).some(({ id }) => id === word) ||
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

export async function resolveNames(
  lookAt: (token: string, scope: Fields, selection: { targets: true }) => Promise<GuestLook>,
  token: string,
  scope: Fields,
  kind: string,
  payload: Fields,
) {
  // A recipient's membership is checked before dispatch. Only a public name
  // in this player's own look can stand for a persona there.
  const action = message(payload.action);
  const target = message(action?.at) ?? action ?? message(payload.instruction) ?? payload;
  const field =
    kind === "examine"
      ? "target"
      : target.kind === "strike"
        ? "targetId"
        : ["personaId", "personId", "to"].find((key) => typeof target[key] === "string");
  if (field && typeof target[field] === "string" && !target[field].startsWith("persona-guest-")) {
    const person = namedPersona(await lookAt(token, scope, { targets: true }), target[field]);
    if (person && person.id !== target[field]) {
      const named = { ...target, [field]: person.id };
      payload =
        target === payload
          ? named
          : action
            ? { ...payload, action: target === action ? named : { ...action, at: named } }
            : { ...payload, instruction: named };
    }
  }
  return payload;
}
