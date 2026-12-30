import { expect, type OnTestFinishedHandler } from "vitest";
import { HOUR, nightTown, URL_ } from "./night-town.js";

/** Bo moves first, so Ada's turn opens after she registers. */
export function table(id: string, piece: string, deadlineMs?: number) {
  return {
    id,
    name: id,
    about: "Take a piece.",
    start: { on: "world" },
    players: { min: 2, max: 2 },
    turns: {
      acts: ["take"],
      pieces: [piece],
      leaveOnExit: false,
      phases: [
        {
          id: "choose",
          rule: "ordered",
          first: 2,
          end: { count: 1 },
          ...(deadlineMs && { deadlineMs, onTimeout: "pass" }),
        },
      ],
    },
    endings: [
      {
        id: "late",
        name: "Late",
        how: "Wait.",
        says: "It is late.",
        when: { is: "elapsed", ms: 10000 * HOUR },
        result: "neither",
      },
    ],
  };
}

export async function atTables(
  finish: (handler: OnTestFinishedHandler) => void,
  games: object[],
  time: "own" | "play" = "play",
) {
  const town = await nightTown(finish, 5, undefined, games, false, time);
  const { feed, register } = await town.teller(URL_);
  town.answers(feed.createWebhookHandler());
  await register(town.ada.token);
  const pass = async (token: string, gameId: string) => {
    const result = await town.call("shared_commons", { token, kind: "game-pass", gameId });
    expect(result.value.outcome?.status, result.text).toBe("committed");
  };
  return { ...town, pass };
}
