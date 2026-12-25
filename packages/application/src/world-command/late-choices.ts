import type { UtilityPick } from "./types.js";

/** A model's answer to a character's question, kept until a step has recorded it. */
export interface HeldChoice {
  readonly choice: string;
  /** The command that asked, so a step forgets only the answer it took. */
  readonly askedBy: string;
}

/** Where answers are kept: with the world's owner, so that they outlast its restarts. */
export interface HeldChoices {
  get(actorId: string): Promise<HeldChoice | null | undefined>;
  /** `null` once a step has recorded it. */
  put(actorId: string, held: HeldChoice | null): Promise<void>;
}

/**
 * Model answers in a world whose time moves with play. No step waits for a model: a character does
 * what the built-in choice says, and the model's answer, once it comes, is held for that character's
 * next decision, whose step records it like any other. An answer is held until that step is on the
 * record. One the next decision doesn't offer is dropped, and one still awaited when the owner
 * restarts never comes, as if the model had not answered.
 */
export class LateChoices {
  readonly #asking = new Set<string>();

  constructor(
    /** Keeps the work alive after the step that began it. */
    private readonly background: (work: Promise<void>) => void,
    private readonly held: HeldChoices,
  ) {}

  /** `ask`, answered at once with what the model said to the character's last question. */
  pick(ask: UtilityPick): UtilityPick {
    const taken = new Map<string, HeldChoice>();
    // One call at a time: each spends from the step's budget before the next asks what is left.
    let earlier: Promise<void> = Promise.resolve();
    const pick: UtilityPick = async (subject) => {
      const { actorId, options } = subject.record;
      const held = await this.held.get(actorId);
      if (held) taken.set(actorId, held);
      if (!this.#asking.has(actorId)) {
        this.#asking.add(actorId);
        const { commandId } = subject;
        earlier = earlier
          .then(() => ask(subject))
          .then((choice) =>
            choice ? this.held.put(actorId, { choice, askedBy: commandId }) : undefined,
          )
          .catch(() => undefined)
          .finally(() => this.#asking.delete(actorId));
        this.background(earlier);
      }
      return held && options.some(({ key }) => key === held.choice) ? held.choice : null;
    };
    pick.recorded = async () => {
      for (const [actorId, { askedBy }] of taken)
        if ((await this.held.get(actorId))?.askedBy === askedBy) await this.held.put(actorId, null);
    };
    return pick;
  }
}
