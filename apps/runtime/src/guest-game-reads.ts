import type {
  createPrivateGameWorld,
  GameAnswer,
  PrivateGameDefinition,
} from "@clockgrove/simulator";
import type { GameFact } from "@clockgrove/world-pack-sdk";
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

// Authored text and target ids can name things the player has not discovered.
function condition(fact: GameFact) {
  const { kind } = fact;
  if (kind === "sensed") return { kind, sense: fact.sense };
  if (kind === "use") return { kind, use: fact.use };
  return { kind };
}

function playerGoals(rules: PrivateGameDefinition["policy"]["game"], current: GameAnswer) {
  if (rules?.cave) return [{ kind: "deposit", count: current.maximumScore }];
  if (rules?.expedition) return [{ kind: "return-with-treasure" }];
  const win = rules?.win;
  if (!win) return [];
  if (!("points" in win)) return [condition(win)];
  const required = new Set(win.points);
  const conditions = rules?.points
    ?.filter(({ id }) => required.has(id))
    .map(({ when }) => condition(when));
  return [{ points: win.points.length, conditions }];
}

export function guestRecap(
  game: Game,
  rules: PrivateGameDefinition["policy"]["game"],
  turns: Map<number, GameAnswer>,
): object {
  const current = game.read();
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
    goals: playerGoals(rules, current),
    answers,
  };
}

export function previewHint(game: Game, level: string) {
  // This resumed session is discarded. Only a committed POST /hint charges the guest.
  const levels = ["nudge", "pointer", "answer"];
  const requested = levels.indexOf(level);
  for (let attempt = 0; attempt < levels.length; attempt++) {
    const result = game.hint();
    if ("refusal" in result) return result;
    const { level: shown, text } = result.hint;
    if (levels.indexOf(shown) >= requested) return { hint: { level: shown, text } };
  }
  throw new Error("Missing hint level");
}
