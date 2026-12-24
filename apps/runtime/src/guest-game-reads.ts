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

type Rules = PrivateGameDefinition["policy"]["game"];

/** The goal a pack states in words, which a guest reads when starting a game and in recap. */
export function statedGoal(rules: Rules) {
  return rules?.cave?.goal ?? rules?.expedition?.goal;
}

const senses: Record<string, string> = {
  listen: "listening",
  touch: "touching what is around you",
  light: "tending a light",
  extinguish: "tending a light",
};

// Authored text and target ids can name things the player has not discovered: say only the kind.
function doing(fact: GameFact) {
  switch (fact.kind) {
    case "moved":
      return "reaching places";
    case "pickup":
      return "picking things up";
    case "drop":
      return "setting things down";
    case "put":
      return "putting things in containers";
    case "use":
      return "using things on other things";
    case "sensed":
      return senses[fact.sense] ?? "using your senses";
    case "sound-stopped":
    case "sound-returned":
      return "changing what you hear";
    case "skill":
      return "trying your hand";
  }
}

const listed = (words: readonly string[]) =>
  words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

function playerGoal(rules: Rules) {
  const stated = statedGoal(rules);
  if (stated) return stated;
  const points = rules?.points ?? [];
  const win = rules?.win;
  const earn = points.length
    ? `You earn points by ${listed([...new Set(points.map(({ when }) => doing(when)))])}.`
    : "";
  const finish = !win
    ? points.length
      ? "There is no win to reach; play as long as you like."
      : "Nothing here earns points; explore as you like."
    : !("points" in win)
      ? `You win by ${doing(win)}.`
      : win.points.length >= points.length
        ? "You win by earning them all."
        : "You win by earning the ones that count.";
  return earn ? `${earn} ${finish}` : finish;
}

export function guestRecap(game: Game, rules: Rules, turns: Map<number, GameAnswer>): object {
  const current = game.read();
  const journal = gameJournal(game, false);
  // A turn replayed as it was then may still name a thing deleted since; the recap never does.
  const gone = new Set(
    journal.flatMap((entry) => (entry.kind === "withdrawn" ? [entry.objectId] : [])),
  );
  const answers = journal.map((entry, index) => {
    const position = index + 1;
    const answer = turns.get(position);
    if (!answer) return { position, ...entry };
    const { turn, outcome, score, sounds, speech, refusal, lightLeft, ...told } =
      playerAnswer(answer);
    const found = told.found?.filter(({ id }) => !gone.has(id));
    return { position, ...entry, turn, outcome, score, sounds, speech, found, refusal, lightLeft };
  });
  return {
    place: game.scene().place,
    carried: playerAnswer(current).inventory,
    ...playerScore(current),
    goal: playerGoal(rules),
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
