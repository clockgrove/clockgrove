import type { createPrivateGameWorld, GameAnswer } from "@clockgrove/simulator";

type Game = ReturnType<ReturnType<typeof createPrivateGameWorld>["resume"]>;

const disclosure = { voiceMode: "interpreted", text: "AI referee decision" } as const;

type PlayerAnswer = {
  [K in Exclude<keyof GameAnswer, "look" | "ruling">]: GameAnswer[K];
} & {
  ruling?: NonNullable<GameAnswer["ruling"]> & { disclosure: typeof disclosure };
  look:
    | Extract<GameAnswer["look"], { ok: false }>
    | {
        ok: true;
        name: string;
        description: string;
        exits: { name: string }[];
        entities: { id: string; name: string; description: string }[];
      };
};

export function playerRefusal({ code, reason }: NonNullable<GameAnswer["refusal"]>) {
  // Mobility appends the binding ID and version to the sentence, including in saved games.
  return {
    code,
    reason: code === "policy-denied" ? reason.replace(/ here under .*/su, " here.") : reason,
  };
}

export function playerScore({ score, maximumScore, rank }: GameAnswer) {
  return { score, maximumScore, rank };
}

export function playerAnswer(answer: GameAnswer): PlayerAnswer {
  const { look } = answer;
  return {
    gameId: answer.gameId,
    guestId: answer.guestId,
    turn: answer.turn,
    ...playerScore(answer),
    outcome: answer.outcome,
    inventory: answer.inventory.map(({ id, name, description }) => ({ id, name, description })),
    sounds: answer.sounds,
    changes: answer.changes,
    found: answer.found,
    refusal: answer.refusal && playerRefusal(answer.refusal),
    ...(answer.ruling && { ruling: { ...answer.ruling, disclosure } }),
    look: look.ok
      ? {
          ok: true,
          name: look.name,
          description: look.description,
          exits: look.exits.map(({ name }) => ({ name })),
          entities: look.entities.map(({ id, name, description }) => ({ id, name, description })),
        }
      : look,
    light: answer.light,
  };
}

export function playerHint({ look, outcome }: PlayerAnswer) {
  const exit = look.ok && look.exits[0];
  return outcome === "playing" && exit ? { kind: "move", exit: exit.name } : null;
}

export function gameJournal(game: Game, owner: boolean) {
  return game.history().map(({ entry, place }) => {
    const { kind } = entry;
    switch (kind) {
      case "action": {
        const { action } = entry;
        if (action.kind !== "referee" || !entry.ruling) return { kind, action, place };
        // The journal keeps the model's proposal for replay; a reader sees only the ruling.
        const { ruling: _proposal, ...described } = action;
        return { kind, action: described, ruling: { ...entry.ruling, disclosure }, place };
      }
      case "hearing":
        return { kind, cause: entry.cause, text: entry.hearing.text, change: entry.hearing.kind };
      case "hint-request":
      case "hint":
        return { ...entry };
      case "point":
        return owner ? entry : { kind, cause: entry.cause };
      case "started":
      case "undo":
      case "start-over":
        return { ...entry, place };
    }
  });
}

export function scorePoints(game: Game, owner: boolean) {
  const awards = game.why().map(({ id, cause, event }) => {
    if (!owner) return { cause, event: { kind: event.kind } };
    return { id, cause, event: "soundId" in event ? { kind: event.kind } : event };
  });
  return [
    ...awards,
    ...game.hintCosts().map(({ cause, cost }) => ({ cause, cost, event: { kind: "hint" } })),
  ];
}
