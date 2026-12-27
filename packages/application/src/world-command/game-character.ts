import type { GameDeclaration } from "@clockgrove/domain";
import type { ShadowDecider } from "../decision-shadow.js";

type Seat = NonNullable<NonNullable<GameDeclaration["turns"]>["characters"]>[number];
export type CharacterModel = (
  actorId: string,
  commandId: string,
  alias: string,
  ceiling: number,
) => ShadowDecider | undefined;
export interface CharacterAnswers {
  readonly gameCharacters: readonly { key: string; action?: string }[];
  readonly revision: string;
}

/** One pending visitor receipt owns all the replies to its act. */
export class CharactersPrepared extends Error {
  constructor(
    readonly recorded: { revision: string; keys: string[] },
    readonly resolve: () => Promise<CharacterAnswers>,
  ) {
    super("Game characters ready to play");
  }
}

export function characterChoices(
  commandId: string,
  revision: string,
  model?: CharacterModel,
  answers?: CharacterAnswers,
) {
  const pending = new Map<string, () => Promise<string | undefined>>();
  return {
    chooseCharacter(
      seat: Seat,
      gameId: string,
      phase: string,
      state: string,
      options: Record<string, string>,
    ) {
      const policy = seat.model;
      const { actorId } = seat;
      const key = JSON.stringify({ gameId, phase, actorId });
      if (!policy || !Object.keys(options).length) return undefined;
      if (answers)
        return answers.revision === revision
          ? answers.gameCharacters.find((one) => one.key === key)?.action
          : undefined;
      if (!model) return undefined;
      pending.set(key, async () => {
        const { alias, maxCostMicrousd } = policy;
        const decider = model(actorId, commandId, alias, maxCostMicrousd);
        const result = await decider?.pick({
          callId: JSON.stringify([commandId, key]),
          alias,
          state,
          options,
          instructions: "Choose your action as the named game character.",
        });
        return result?.status === "completed" && Object.hasOwn(options, result.label)
          ? result.label
          : undefined;
      });
      return undefined;
    },
    prepare() {
      if (!pending.size) return;
      throw new CharactersPrepared({ revision, keys: [...pending.keys()] }, async () => {
        const gameCharacters = [];
        for (const [key, ask] of pending) {
          const action = await ask().catch(() => undefined);
          gameCharacters.push({ key, ...(action && { action }) });
        }
        return { revision, gameCharacters };
      });
    },
  };
}
