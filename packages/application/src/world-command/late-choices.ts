import type { UtilityPick } from "./types.js";

/**
 * Model answers in a world whose time moves with play. No step waits for a model: a character does
 * what the built-in choice says, and the model's answer, once it comes, is held for that character's
 * next decision, whose step records it like any other. An answer the next decision doesn't offer is
 * dropped. The answers are in memory only: one lost with it is as if the model had not answered.
 */
export class LateChoices {
  readonly #held = new Map<string, string>();
  readonly #asking = new Set<string>();

  /** `background` keeps the work alive after the step that began it. */
  constructor(private readonly background: (work: Promise<void>) => void) {}

  /** `ask`, answered at once with what the model said to the character's last question. */
  pick(ask: UtilityPick): UtilityPick {
    return async (subject) => {
      const { actorId, options } = subject.record;
      const held = this.#held.get(actorId);
      this.#held.delete(actorId);
      if (!this.#asking.has(actorId)) {
        this.#asking.add(actorId);
        this.background(
          ask(subject)
            .then((answer) => {
              if (answer) this.#held.set(actorId, answer);
            })
            .catch(() => undefined)
            .finally(() => this.#asking.delete(actorId)),
        );
      }
      return options.some(({ key }) => key === held) ? held : null;
    };
  }
}
