import * as list from "./families.js";
import type { GuestCommand, GuestFamilies, GuestFamily, Ordered } from "./family.js";

// A family that declares its id and is missing from the list does not compile here.
const listed: {
  readonly [K in keyof GuestFamilies as `${K}GuestFamily`]: GuestFamily<K>;
} = list;

export const guestFamilies: readonly GuestFamily[] = Object.values(listed);

/** Every family's named parts of one sort; a name two families give is a mistake, refused at load. */
export function namedParts<Part>(
  partsOf: (family: GuestFamily) => Readonly<Record<string, Part>> | undefined,
): ReadonlyMap<string, Part> {
  const parts = new Map<string, Part>();
  for (const family of guestFamilies)
    for (const [name, part] of Object.entries(partsOf(family) ?? {})) {
      if (parts.has(name)) throw new Error(`Two guest families give ${name}`);
      parts.set(name, part);
    }
  return parts;
}

/** Every family's commands, by command type. */
export const guestCommands = namedParts<GuestCommand>((family) => family.commands);

/** The part only one family gives; none or two is a mistake, refused at load. */
function onePart<Name extends "talk" | "opening">(name: Name): NonNullable<GuestFamily[Name]> {
  const [part, ...others] = guestFamilies.flatMap((family) => family[name] ?? []);
  if (part === undefined || others.length > 0) throw new Error(`One guest family gives ${name}`);
  return part as NonNullable<GuestFamily[Name]>;
}

/** The one family's talk with a resident. */
export const guestTalk = onePart("talk");

/** The one family's opening of a played photo or recording. */
export const guestOpening = onePart("opening");

/** `[name, part]` pairs by their parts' order, then by name, whatever order the list is in. */
export function inOrder<Part extends Ordered>(
  parts: Iterable<readonly [string, Part]>,
): (readonly [string, Part])[] {
  return [...parts].sort(
    ([a, { order: first }], [b, { order: second }]) =>
      first - second || (a < b ? -1 : a > b ? 1 : 0),
  );
}
