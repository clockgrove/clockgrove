import { type GameDeclaration, samePerson, TRY_RESULTS } from "@clockgrove/domain";
import { isRecord } from "../visitor/reading.js";
import type { WorldCommandAppend } from "./types.js";

function refusalOf(branch: WorldCommandAppend) {
  const value = branch.stableResult;
  if (branch.outcome !== "rejected" || !isRecord(value) || !isRecord(value.refusal)) return;
  const { code, reason, actHash } = value.refusal;
  return typeof reason === "string" ? { code, reason, actHash } : undefined;
}

/** Each branch is an ordinary try on a detached document. Nothing from it is appended,
 * even a clock change. Whitelist the player's own outcome, never the hypothetical events. */
export function previewStakes(
  games: readonly GameDeclaration[] | undefined,
  judge: (
    result: (typeof TRY_RESULTS)[number],
    warningActHash?: string,
  ) => {
    settled: WorldCommandAppend;
    tried: WorldCommandAppend["tried"];
  },
): WorldCommandAppend {
  const results: Record<string, unknown> = {};
  let test: string | undefined;
  let does: string | undefined;
  let warning: { code: string; reason: string } | undefined;
  let blocked: WorldCommandAppend | undefined;
  for (const result of TRY_RESULTS) {
    let attempt = judge(result);
    const notice = refusalOf(attempt.settled);
    if (notice?.code === "confirmation-required" && typeof notice.actHash === "string") {
      warning = { code: notice.code, reason: notice.reason };
      attempt = judge(result, notice.actHash);
    }
    const { settled: branch, tried } = attempt;
    const denial = refusalOf(branch);
    if (denial?.code === "needs-piece") {
      blocked ??= branch;
      results[result] = { code: denial.code, reason: denial.reason };
      continue;
    }
    if (branch.outcome !== "committed") return branch;
    const state = branch.after?.state.games;
    if (!tried || !state) throw new TypeError("A try must settle its game");
    const who = tried.fact;
    const ended = state.ended.find((game) => game.gameId === who.gameId);
    const played = ended ?? state.open.find((game) => game.gameId === who.gameId);
    const player = played?.players.find((one) => samePerson(one, who));
    const declaration = games
      ?.find((game) => game.id === played?.game)
      ?.tests?.find((one) => one.id === who.test);
    if (!declaration || !player) throw new TypeError("A try must belong to its player");
    test = declaration.id;
    does = declaration.does;
    results[result] = {
      ...declaration[result],
      ...(declaration.preview !== "words" && {
        score: player.score,
        ending: ended?.players.find((one) => samePerson(one, who))?.result ?? null,
      }),
    };
  }
  if (!test && blocked) return blocked;
  // A receipt without a physical commit uses the journal's rejected path.
  return {
    outcome: "rejected",
    events: [],
    projectionDelta: null,
    stableResult: {
      status: "preview",
      stakes: { test, does, results, ...(warning && { warning }) },
    },
  };
}
