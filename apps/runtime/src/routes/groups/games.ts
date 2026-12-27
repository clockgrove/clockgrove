import { ContractDecodeError } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { GAME_HINT_LEVELS, type GameHintLevel } from "@clockgrove/domain";
import type { RuntimeScope } from "../../types.js";
import type { PostgreSqlCommandOwner } from "../../world-commands.js";
import { type RouteGroup, route } from "../group.js";
import { visitorRead } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteGroups {
    games: true;
  }
}

declare module "../visitor-read.js" {
  interface VisitorReads {
    /** The world's games as one visitor may read them (`shared_games`). */
    visitorGames?(
      scope: RuntimeScope,
      context: TrustedContext,
    ): ReturnType<PostgreSqlCommandOwner["visitorGames"]>;
    /** Help with a game one visitor plays (`play_hint`). */
    visitorHint?(
      scope: RuntimeScope,
      context: TrustedContext,
      level: GameHintLevel,
      gameId?: string,
      backTo?: string,
    ): ReturnType<PostgreSqlCommandOwner["visitorHint"]>;
  }
}

/** The world's games. */
export const gamesRoutes: RouteGroup<"games"> = {
  id: "games",
  routes: [
    route({
      path: "/v1/runtime/visitors/games",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command" },
      handle: (server, request, note, right) =>
        visitorRead(server, request, note, right, {
          name: "visitorGames",
          ask: async (read, scope, context) => ({ answer: await read(scope, context), ok: true }),
        }),
    }),
    route({
      path: "/v1/runtime/visitors/hint",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command" },
      handle: (server, request, note, right) =>
        visitorRead(server, request, note, right, {
          name: "visitorHint",
          split: splitHint,
          ask: async (read, scope, context, { level, gameId, backTo }) => {
            const answer = await read(scope, context, level, gameId, backTo);
            return { answer, ok: answer.ok };
          },
        }),
    }),
  ],
};

function splitHint(body: unknown) {
  const { level, gameId, backTo, ...scope } = (body ?? {}) as Record<string, unknown>;
  if (
    backTo !== undefined &&
    (typeof backTo !== "string" || !backTo || level !== undefined || gameId !== undefined)
  )
    throw new ContractDecodeError("backTo", "expected a visited place id without level or gameId");
  const asked = level === undefined ? "nudge" : GAME_HINT_LEVELS.find((one) => one === level);
  if (asked === undefined)
    throw new ContractDecodeError("level", `expected ${GAME_HINT_LEVELS.join(", ")}`);
  if (gameId !== undefined && typeof gameId !== "string")
    throw new ContractDecodeError("gameId", "expected a game's id");
  return {
    scope,
    query: {
      level: asked,
      ...(backTo !== undefined && { backTo }),
      ...(gameId !== undefined && { gameId }),
    },
  };
}
