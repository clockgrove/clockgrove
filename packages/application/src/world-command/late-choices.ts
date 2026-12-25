import type { UtilityPick } from "./types.js";

/** Where answers are kept: with the world's owner, so that they outlast its restarts. */
export interface HeldChoices {
  get(actorId: string): Promise<string | null | undefined>;
  /** `null` once a step has recorded it. */
  put(actorId: string, choice: string | null): Promise<void>;
}

type Subject = Parameters<UtilityPick>[0];

/**
 * Model answers in a world whose time moves with play. No step waits for a model: a character does
 * what the built-in choice says, and the model's answer, once it comes, is held for that character's
 * next decision, whose step records it like any other. The model is asked again only once that step is
 * on the record, so a character has one answer or one call at a time, and a step that failed finds the
 * same answer when it is tried again. An answer the next decision doesn't offer is dropped, and one
 * still awaited when the owner restarts never comes, as if the model had not answered.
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
    const took = new Map<string, Subject>();
    // One call at a time: each spends from the step's budget before the next asks what is left.
    let earlier: Promise<void> = Promise.resolve();
    const askFor = (subject: Subject) => {
      const { actorId } = subject.record;
      if (this.#asking.has(actorId)) return;
      this.#asking.add(actorId);
      earlier = earlier
        .then(() => ask(subject))
        .then((choice) => (choice ? this.held.put(actorId, choice) : undefined))
        .catch(() => undefined)
        .finally(() => this.#asking.delete(actorId));
      this.background(earlier);
    };
    const pick: UtilityPick = async (subject) => {
      const { actorId } = subject.record;
      if (this.#asking.has(actorId)) return null;
      const choice = await this.held.get(actorId);
      if (!choice) {
        askFor(subject);
        return null;
      }
      took.set(actorId, subject);
      return choice;
    };
    pick.recorded = async (decisions) => {
      // One the menu didn't offer is recorded as invalid, and is used up too.
      const used = decisions.filter(({ status }) => status === "picked" || status === "invalid");
      for (const actorId of new Set(used.map((decision) => decision.actorId))) {
        await this.held.put(actorId, null);
        // A step whose answers an earlier owner recorded has no question to ask here: the next does.
        const subject = took.get(actorId);
        if (subject) askFor(subject);
      }
    };
    return pick;
  }
}
