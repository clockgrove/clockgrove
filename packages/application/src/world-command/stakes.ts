import { type GameDeclaration, samePerson, TRY_RESULTS } from "@clockgrove/domain";
import type { WorldCommandAppend } from "./types.js";

/** Each branch is an ordinary try on a detached document. Nothing from it is appended,
 * even a clock change. Whitelist the player's own outcome, never the hypothetical events. */
export function previewStakes(
  games: readonly GameDeclaration[] | undefined,
  judge: (result: (typeof TRY_RESULTS)[number]) => WorldCommandAppend,
): WorldCommandAppend {
  const results: Record<string, unknown> = {};
  let test: string | undefined;
  let does: string | undefined;
  for (const result of TRY_RESULTS) {
    const branch = judge(result);
    if (branch.outcome !== "committed") return branch;
    const state = branch.after?.state.games;
    const { skill } = branch.stableResult as {
      skill: { test: string; happens: boolean; words: string };
    };
    const fact = branch.events.find(
      (event) =>
        (event.payload as { fact?: { action?: string } } | null)?.fact?.action === "game-try",
    );
    if (!fact || !state) throw new TypeError("A try must settle its game");
    const { fact: who } = fact.payload as { fact: import("@clockgrove/kernel").GameTry };
    const ended = state.ended.find((game) => game.gameId === who.gameId);
    const played = ended ?? state.open.find((game) => game.gameId === who.gameId);
    const player = played?.players.find((one) => samePerson(one, who));
    const declaration = games
      ?.find((game) => game.id === played?.game)
      ?.tests?.find((one) => one.id === skill.test);
    if (!declaration || !player) throw new TypeError("A try must belong to its player");
    test = declaration.id;
    does = declaration.does;
    results[result] = {
      happens: skill.happens,
      words: skill.words,
      ...(declaration.preview !== "words" && {
        score: player.score,
        ending: ended?.players.find((one) => samePerson(one, who))?.result ?? null,
      }),
    };
  }
  // A receipt without a physical commit uses the journal's rejected path.
  return {
    outcome: "rejected",
    events: [],
    projectionDelta: null,
    stableResult: { status: "preview", stakes: { test, does, results } },
  };
}
