// Senses shared by turn and look decoders.
import {
  ContractDecodeError,
  integer,
  nonNegativeInteger,
  string,
} from "@clockgrove/contracts/client";
import { choice, fieldsAt, list, yes } from "./decode.js";

const fields = fieldsAt("turn");

export function positiveInteger(value: unknown, path: string) {
  const n = nonNegativeInteger(value, path);
  if (!n) throw new ContractDecodeError(path, "expected a positive integer");
  return n;
}

/** How a pack says a name reads in a sentence; absent when the pack declares nothing. */
export const reading = { proper: yes, article: string };

export const decodeVisibleFacts = list(
  fields({
    subject: string,
    fact: string,
    value: string,
    words: string,
    senses(value: unknown, path: string) {
      if (!Array.isArray(value) || value.length !== 1 || value[0] !== "sight")
        throw new ContractDecodeError(path, "expected sight only");
      return ["sight"] as const;
    },
  }),
);

const light = choice("daylight", "lantern", "dark");
export function decodeTurnLight(value: unknown, path = "light") {
  return light(value, path);
}
export type TurnLight = ReturnType<typeof decodeTurnLight>;

export const decodeTurnPerson = fields(
  { id: string, name: string, kind: choice("visitor", "inhabitant") },
  reading,
);
export type TurnPerson = ReturnType<typeof decodeTurnPerson>;

export const decodeMixDistance = positiveInteger;

/** A standing sound as heard from a place: by its description, with the exit it comes through. */
export const decodeHeardSound = fields(
  { sound: string, text: string },
  { exit: string, distanceM: positiveInteger },
);
export type HeardSound = ReturnType<typeof decodeHeardSound>;

/** What the player's own body can do, in a world whose players have bodies. */
export const decodeAbilities = fieldsAt("abilities")(
  { body: string, needs: list(string) },
  {
    mendedBy: string,
    hands: integer,
    strength: string,
    reach: string,
    senses: list(string),
    mends: list(string),
    tiredness: fieldsAt("tiredness")({ limit: integer, restMs: integer }),
  },
);
