import type { PrivateGameAnswer } from "./private-games.js";

/**
 * The ids of the things and people an answer told its visitor of, wherever it names them: in view,
 * carried, present, speaking, found by touch, in an ask or offer, or in a fact about them.
 */
export function idsShown(answer: PrivateGameAnswer): string[] {
  return [
    ...(answer.look.ok ? answer.look.entities : []),
    ...answer.inventory,
    ...answer.people,
    ...(answer.found ?? []),
    ...(answer.speech ?? []).map(({ speaker }) => speaker),
    ...(answer.together ?? []).flatMap(({ person, objectId }) => [
      person,
      ...(objectId === undefined ? [] : [{ id: objectId }]),
    ]),
    ...(answer.lightLeft === undefined ? [] : [answer.lightLeft]),
    ...(answer.facts ?? []).map(({ subject }) => ({ id: subject })),
    ...(answer.fastenings ?? []).map(({ target }) => ({ id: target })),
  ].map(({ id }) => id);
}

/** Whether two answers were given to one visitor in one game. */
export function sameVisitor(a: PrivateGameAnswer, b: PrivateGameAnswer): boolean {
  return a.gameId === b.gameId && a.guestId === b.guestId;
}

/**
 * What one visitor was shown so far in one game, from the answers handed to it in order; another
 * game or visitor starts afresh. It vouches for the whole history only when it was handed the
 * visitor's turns from turn 0 with none missing: otherwise something may have been shown before,
 * and nothing can be called new.
 */
export class AnswerHistory {
  #latest: PrivateGameAnswer | undefined;
  #ids = new Set<string>();
  /** The visitor's latest turn handed over; -1 before the first. */
  #turn = -1;
  #whole = true;

  /**
   * Adds `answer`, and `before` when it is the same visitor's in the same game. Gives the ids of
   * the things and people shown before `answer`, or undefined when that history has a gap.
   */
  add(answer: PrivateGameAnswer, before?: PrivateGameAnswer): readonly string[] | undefined {
    if (this.#latest !== undefined && !sameVisitor(this.#latest, answer)) {
      this.#ids = new Set();
      this.#turn = -1;
      this.#whole = true;
    }
    this.#latest = answer;
    if (before !== undefined && sameVisitor(before, answer)) {
      this.#follow(before);
      this.#turn = Math.max(this.#turn, before.turn);
      this.#keep(before);
    }
    this.#follow(answer);
    const seen = this.#whole ? [...this.#ids] : undefined;
    // An undo or a start over goes back to an earlier turn; the ids shown since are kept.
    this.#turn = answer.turn;
    this.#keep(answer);
    return seen;
  }

  #follow({ turn }: PrivateGameAnswer): void {
    if (turn > this.#turn + 1) this.#whole = false;
  }

  #keep(answer: PrivateGameAnswer): void {
    for (const id of idsShown(answer)) this.#ids.add(id);
  }
}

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
