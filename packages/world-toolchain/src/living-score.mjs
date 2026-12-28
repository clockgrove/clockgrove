/** @typedef {{id?: string, game?: string, score?: number, maximum?: number, result?: string}} Score */

/** A games answer lists past games oldest first. An active game supersedes those endings.
 * @param {any} call @returns {Score[]} */
export function scoresOf(call) {
  if (!call?.answer || call.error) return [];
  const { gameScore, playing = [], ended = [] } = call.answer;
  if (call.name !== "play_games") return gameScore ? [gameScore] : [];
  return [...ended, ...playing].flatMap((game) => {
    const player = game.players?.find((/** @type {any} */ p) => p.you);
    return player
      ? [
          {
            id: game.id ?? game.gameId,
            game: game.game?.id,
            score: game.score?.yours ?? player.score,
            maximum: game.score?.maximum,
            result: player.result,
          },
        ]
      : [];
  });
}

/** Keep the high score across starts, but never carry an ending into the next game.
 * @param {Iterable<any>} calls */
export function standing(calls) {
  let score = null;
  let maximumScore = null;
  // A shared report interleaves visitors, each with a separate final answer.
  const wins = new Map();
  for (const call of calls) {
    if (!call?.answer || call.error) continue;
    const scores = scoresOf(call);
    for (const row of scores) {
      if (typeof row.score === "number" && Number.isFinite(row.score))
        score = score === null ? row.score : Math.max(score, row.score);
      if (typeof row.maximum === "number" && Number.isFinite(row.maximum))
        maximumScore = maximumScore === null ? row.maximum : Math.max(maximumScore, row.maximum);
    }
    const last = scores.at(-1);
    if (last || call.name === "play_start" || call.name === "play_games") {
      wins.delete(call.player);
      if (last?.result === "win") wins.set(call.player, call);
    }
  }
  return { score, maximumScore, win: [...wins.values()].at(-1) };
}
