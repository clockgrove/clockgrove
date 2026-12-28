import { type PrivateGameAnswer, sameVisitor } from "@clockgrove/client";
/**
 * What the desk is asked to show: the answer, the one before when it is the same visitor's in the
 * same game, and the ids earlier answers showed when the whole history is known.
 */
export function deskRequest(
  answer: PrivateGameAnswer,
  before: PrivateGameAnswer | undefined,
  seen: readonly string[] | undefined,
): object {
  return {
    answer,
    ...(before === undefined || !sameVisitor(before, answer) ? {} : { before }),
    ...(seen === undefined ? {} : { seen }),
  };
}
