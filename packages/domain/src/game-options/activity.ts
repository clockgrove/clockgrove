// game-order: before tests
import { z } from "zod";
import { type GameOption, person, personOf, samePerson } from "../game-option.js";

declare module "../games.js" {
  interface GameDeclaration {
    readonly abandonAfterMs?: number;
  }
  interface GamePlayer {
    readonly activeAt?: bigint;
  }
  interface GameOptionFacts {
    activity: { readonly action: "game-active" | "game-inactive" };
  }
}
const CODE = "INVALID_POLICY";
export const option: GameOption = {
  keys: ["abandonAfterMs"],
  reader:
    () =>
    ({ raw, at, fail }, { sides }) => {
      if (raw.abandonAfterMs !== undefined && !sides)
        fail(CODE, `${at}.abandonAfterMs`, "expected a game with sides");

      return {};
    },
  finish({ raw, at, whole }) {
    return {
      ...(raw.abandonAfterMs !== undefined && {
        abandonAfterMs: whole(raw.abandonAfterMs, `${at}.abandonAfterMs`, 1),
      }),
    };
  },
  player: { activeAt: z.bigint().min(0n).optional() },
  join: (seat, time) => (seat.sideId ? { activeAt: time } : {}),
  facts: [
    {
      schema: z.strictObject({ action: z.literal("game-active"), ...person }),
      apply: ({ became, time }) => became({ activeAt: time }),
    },
    {
      schema: z.strictObject({ action: z.literal("game-inactive"), ...person }),
      apply: ({ leave }) => leave(),
    },
  ],
  settle(game, open, time, actor, record) {
    const { gameId } = open;
    if (open.sides && game.abandonAfterMs !== undefined) {
      for (const player of open.players) {
        if (player.activeAt === time) continue;
        if (player.activeAt === undefined || (actor && samePerson(actor, player)))
          record({ action: "game-active", ...personOf(player), gameId });
        else if (
          !open.turn?.holder &&
          !open.turn?.waits &&
          time - player.activeAt >= BigInt(game.abandonAfterMs)
        )
          record({ action: "game-inactive", ...personOf(player), gameId });
      }
    }
  },
};
