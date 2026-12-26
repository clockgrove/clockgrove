import { type AccountClaim, hasCharacter, type WorldEntity } from "@clockgrove/domain";

/** The one a world event names, where they are what an account asks for. Whoever died is a person still. */
// package-export
export function namedForAccount(
  things: readonly WorldEntity[],
  id: string | null,
  answer: AccountClaim["answer"],
): string | null {
  const thing = things.find((one) => one.objectId === id);
  return thing && hasCharacter(thing) === (answer === "person") ? id : null;
}
