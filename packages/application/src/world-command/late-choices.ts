import type { LateChoiceStep, RecordedUtilityDecisions, UtilityPick } from "./types.js";

/** A model's answer, and the command of the step that took it, if one has. */
export type HeldChoice = Readonly<{
  choice: NonNullable<Awaited<ReturnType<UtilityPick>>>;
  takenBy?: string;
}>;

/** Where answers are kept: with the world's owner, so that they outlast its restarts. */
export interface HeldChoices {
  get(actorId: string): Promise<HeldChoice | null | undefined>;
  /** Resolves once it is kept for good. `null` once a step has recorded the answer. */
  put(actorId: string, held: HeldChoice | null): Promise<void>;
}

/** Whose answers these decisions used up. One the menu didn't offer is recorded as invalid, and is too. */
const usedBy = (decisions: RecordedUtilityDecisions) =>
  new Set(
    decisions
      .filter(
        ({ record: { status } }) =>
          status === "picked" || status === "invalid" || status === "budget",
      )
      .map(({ record }) => record.actorId),
  );

type Subject = Parameters<UtilityPick>[0];

/**
 * Model answers in a world whose time moves with play. No step waits for a model: a character does
 * what the built-in choice says, and the model's answer, once it comes, is held for that character's
 * next decision, whose step records it like any other. The model is asked again only once that step is
 * on the record, so a character has one answer or one call at a time, and a step that failed finds the
 * same answer when it is tried again. Before a step uses an answer, the answer is marked with that
 * step's command: an owner that restarts looks up its receipt, so an answer already recorded is not
 * used twice. An answer the next decision doesn't offer is dropped, and one still awaited when the
 * owner restarts never comes, as if the model had not answered.
 */
export class LateChoices {
  readonly #asking = new Set<string>();

  constructor(
    /** Keeps the work alive after the step that began it. */
    private readonly background: (work: Promise<void>) => void,
    private readonly held: HeldChoices,
  ) {}

  /** `ask`, answered at once with what the model said to the character's last question. */
  pick(ask: UtilityPick, { commandId, recordedBy }: LateChoiceStep): UtilityPick {
    const took = new Map<string, Subject>();
    // One call at a time: each spends from the step's budget before the next asks what is left.
    let earlier: Promise<void> = Promise.resolve();
    const askFor = (subject: Subject) => {
      const { actorId } = subject.record;
      if (this.#asking.has(actorId)) return;
      this.#asking.add(actorId);
      earlier = earlier
        .then(() => ask(subject))
        .then((choice) => (choice != null ? this.held.put(actorId, { choice }) : undefined))
        .catch(() => undefined)
        .finally(() => this.#asking.delete(actorId));
      this.background(earlier);
    };
    const pick: UtilityPick = async (subject) => {
      const { actorId } = subject.record;
      // One answer settles one decision, though a step may hold several of one character's.
      if (this.#asking.has(actorId) || took.has(actorId)) return null;
      const held = await this.held.get(actorId);
      const { takenBy } = held ?? {};
      const spent =
        takenBy !== undefined &&
        takenBy !== commandId &&
        usedBy((await recordedBy(takenBy)) ?? []).has(actorId);
      if (!held || spent) {
        askFor(subject);
        return null;
      }
      if (takenBy !== commandId)
        await this.held.put(actorId, { choice: held.choice, takenBy: commandId });
      took.set(actorId, subject);
      return held.choice;
    };
    pick.recorded = async (decisions) => {
      for (const actorId of usedBy(decisions)) {
        await this.held.put(actorId, null);
        // A step whose answers an earlier owner recorded has no question to ask here: the next does.
        const subject = took.get(actorId);
        if (subject) askFor(subject);
      }
    };
    return pick;
  }
}
