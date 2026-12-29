import type { GameDeclaration } from "@clockgrove/domain";
import type { LiveDecisionRecord } from "@clockgrove/kernel";
import {
  type ShadowDecider,
  type ShadowModelOutcome,
  spentDecisionBudget,
} from "../decision-shadow.js";

type Seat = NonNullable<NonNullable<GameDeclaration["turns"]>["characters"]>[number];
export type CharacterModel = (
  actorId: string,
  commandId: string,
  alias: string,
  ceiling: number,
) => ShadowDecider | undefined;
export interface CharacterAnswers {
  readonly gameCharacters: readonly {
    key: string;
    action?: string;
    reason?: string;
    modelStatus: LiveDecisionRecord["status"];
  }[];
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

export interface CharacterChoice {
  readonly seat: Seat;
  readonly gameId: string;
  readonly phase: string;
  readonly index: number;
  readonly operand?: string;
  readonly state: string;
  readonly options: Record<string, string>;
}

function choiceKey({ gameId, phase, seat, index, operand }: CharacterChoice) {
  return JSON.stringify({ gameId, phase, actorId: seat.actorId, index, operand });
}

export function characterFailure(
  result: Extract<ShadowModelOutcome, { status: "failed" }> | undefined,
): "budget" | "invalid" | "off" | "unavailable" {
  if (!result) return "off";
  if (spentDecisionBudget(result.code)) return "budget";
  return result.invalidChoice || result.code === "invalid_output" || result.code === "refused"
    ? "invalid"
    : "unavailable";
}

async function ask(model: CharacterModel, commandId: string, key: string, choice: CharacterChoice) {
  const { seat, state, options } = choice;
  const { alias, maxCostMicrousd } = seat.model!;
  const decider = model(seat.actorId, commandId, alias, maxCostMicrousd);
  const result = await decider?.pick({
    callId: JSON.stringify([commandId, key]),
    alias,
    state,
    options,
    instructions: "Choose your action as the named game character.",
  });
  if (result?.status !== "completed") return { key, modelStatus: characterFailure(result) };
  return Object.hasOwn(options, result.label)
    ? { key, action: result.label, modelStatus: "picked" as const }
    : { key, modelStatus: "invalid" as const };
}

// Pause at the first model choice. The pending receipt owns one dispatch, so resume
// the snapshot outside the lock and build each later menu from the selected act.
// On settlement run the same turns synchronously from the recorded answers.
export function characterChoices<T>(
  turns: Generator<CharacterChoice, T, string | undefined>,
  commandId: string,
  revision: string,
  model?: CharacterModel,
  answers?: CharacterAnswers,
): T {
  let step = turns.next();
  if (!step.done && model && !answers) {
    throw new CharactersPrepared({ revision, keys: [choiceKey(step.value)] }, async () => {
      const gameCharacters = [];
      while (!step.done) {
        const key = choiceKey(step.value);
        const answer: CharacterAnswers["gameCharacters"][number] = await ask(
          model,
          commandId,
          key,
          step.value,
        ).catch(() => ({ key, modelStatus: "unavailable" as const }));
        gameCharacters.push(answer);
        step = turns.next(answer.action);
      }
      return { revision, gameCharacters };
    });
  }
  const saved = new Map(
    answers?.revision === revision
      ? answers.gameCharacters.map(({ key, action }) => [key, action] as const)
      : [],
  );
  while (!step.done) step = turns.next(saved.get(choiceKey(step.value)));
  return step.value;
}
