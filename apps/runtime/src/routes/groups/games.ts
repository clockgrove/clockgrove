import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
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
  ],
};
