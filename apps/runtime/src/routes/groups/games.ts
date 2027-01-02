import { ContractDecodeError } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { GAME_HINT_LEVELS, type GameHintLevel } from "@clockgrove/domain";
import type { hintHistory } from "@clockgrove/persistence";
import { OBSERVE_GRANT } from "../../inspector.js";
import type { RuntimeScope } from "../../types.js";
import type { PostgreSqlCommandOwner } from "../../world-commands.js";
import { type RouteGroup, route } from "../group.js";
import { playOperation } from "../play.js";
import { visitorRead } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteGroups {
    games: true;
  }
}

declare module "../visitor-read.js" {
  interface VisitorReads {
    visitorHintHistory?(
      scope: RuntimeScope,
      context: TrustedContext,
      before?: string,
    ): ReturnType<typeof hintHistory>;
    /** The world's games as one visitor may read them (`play_games`). */
    visitorGames?(
      scope: RuntimeScope,
      context: TrustedContext,
    ): ReturnType<PostgreSqlCommandOwner["visitorGames"]>;
    /** Help with a game one visitor plays (`play_hint`). */
    visitorHint?(
      scope: RuntimeScope,
      context: TrustedContext,
      level: GameHintLevel | undefined,
      gameId?: string,
      backTo?: string,
      preview?: boolean,
    ): ReturnType<PostgreSqlCommandOwner["visitorHint"]>;
  }
}

/** The world's games. */
export const gamesRoutes: RouteGroup<"games"> = {
  id: "games",
  routes: [
    route({
      path: "/v1/runtime/visitors/hint-history",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT },
      handle: (server, request, note, right) =>
        visitorRead(server, request, note, right, {
          name: "visitorHintHistory",
          split(body) {
            const { before, ...scope } = (body ?? {}) as Record<string, unknown>;
            if (
              before !== undefined &&
              (typeof before !== "string" ||
                !/^\d{1,19}$/.test(before) ||
                BigInt(before) > 9223372036854775807n)
            )
              throw new ContractDecodeError("before", "expected a hint history cursor");
            return { scope, query: before };
          },
          ask: async (read, scope, context, before) => ({
            answer: await read(scope, context, before),
            ok: true,
          }),
        }),
    }),
    playOperation({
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
          texts: ({ backTo, gameId }) =>
            [backTo, gameId].filter((id): id is string => typeof id === "string"),
          ask: async (read, scope, context, { level, gameId, backTo, preview }) => {
            const answer = await read(scope, context, level, gameId, backTo, preview);
            return { answer, ok: answer.ok };
          },
        }),
    }),
  ],
};

function splitHint(body: unknown) {
  const { level, gameId, backTo, preview, ...scope } = (body ?? {}) as Record<string, unknown>;
  if (
    backTo !== undefined &&
    (typeof backTo !== "string" || !backTo || level !== undefined || gameId !== undefined)
  )
    throw new ContractDecodeError("backTo", "expected a visited place id without level or gameId");
  if (preview !== undefined && (typeof preview !== "boolean" || backTo !== undefined))
    throw new ContractDecodeError("preview", "expected a boolean for a game hint");
  const asked = GAME_HINT_LEVELS.find((one) => one === level);
  if (level !== undefined && asked === undefined)
    throw new ContractDecodeError("level", `expected ${GAME_HINT_LEVELS.join(", ")}`);
  if (gameId !== undefined && typeof gameId !== "string")
    throw new ContractDecodeError("gameId", "expected a game's id");
  return {
    scope,
    query: {
      level: asked,
      ...(preview !== undefined && { preview }),
      ...(backTo !== undefined && { backTo }),
      ...(gameId !== undefined && { gameId }),
    },
  };
}
