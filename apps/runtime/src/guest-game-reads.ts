import type {
  createPrivateGameWorld,
  GameAnswer,
  PrivateGameDefinition,
} from "@clockgrove/simulator";
import { gameJournal, playerAnswer, playerScore, scorePoints } from "./private-game-view.js";

type Game = ReturnType<ReturnType<typeof createPrivateGameWorld>["resume"]>;

// Character decisions can describe an offstage actor. Only the resulting perceptions
// and the player's own inputs belong in the chain, never the decision or raw facts.
export function guestWhy(game: Game, event: number, score: boolean) {
  const journal = gameJournal(game, false);
  function chain(position: number) {
    const events = [];
    while (position > 0) {
      const entry = journal[position - 1];
      if (!entry) break;
      events.push({ position, ...entry });
      const cause =
        "cause" in entry
          ? entry.cause
          : "action" in entry && typeof entry.action === "number"
            ? entry.action
            : null;
      if (!cause || cause >= position) break;
      position = cause;
    }
    return events;
  }
  if (score)
    return {
      points: scorePoints(game, false).map((point) => ({ ...point, chain: chain(point.cause) })),
    };
  const events = chain(event);
  return events.length ? { chain: events } : undefined;
}

export function guestRecap(
  game: Game,
  rules: PrivateGameDefinition["policy"]["game"],
  turns: Map<number, GameAnswer>,
): object {
  const current = game.read();
  // Authored goal text may name treasure the guest has not discovered.
  const win = rules?.win;
  const goals = rules?.cave
    ? [{ kind: "deposit", count: current.maximumScore }]
    : rules?.expedition
      ? [{ kind: "return-with-treasure" }]
      : win
        ? ["points" in win ? { points: win.points.length } : { kind: win.kind }]
        : [];
  const answers = gameJournal(game, false).map((entry, index) => {
    const position = index + 1;
    const answer = turns.get(position);
    if (!answer) return { position, ...entry };
    const { turn, outcome, score, sounds, speech, found, refusal } = playerAnswer(answer);
    return { position, ...entry, turn, outcome, score, sounds, speech, found, refusal };
  });
  return {
    place: game.scene().place,
    carried: playerAnswer(current).inventory,
    ...playerScore(current),
    goals,
    answers,
  };
}

export function previewHint(game: Game, level: string) {
  // This resumed session is discarded. Only a committed POST /hint charges the guest.
  for (const step of ["nudge", "pointer", "answer"]) {
    const result = game.hint();
    if ("refusal" in result) return result;
    const { level: shown, text } = result.hint;
    if (shown === level || shown === "answer" || step === "answer")
      return { hint: { level: shown, text } };
  }
  throw new Error("Missing hint level");
}
