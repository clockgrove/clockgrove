import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import type { RuntimeScope } from "../../types.js";
import type { PostgreSqlCommandOwner } from "../../world-commands.js";
import type { RouteGroup } from "../group.js";
import { playOperation } from "../play.js";
import { visitorRead } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteGroups {
    away: true;
  }
}

declare module "../visitor-read.js" {
  interface VisitorReads {
    /** What happened to a returning player's own things, plots and people (`play_join`). */
    visitorAway?(
      scope: RuntimeScope,
      context: TrustedContext,
    ): ReturnType<PostgreSqlCommandOwner["visitorAway"]>;
  }
}

/** What happened while a player was away. */
export const awayRoutes: RouteGroup<"away"> = {
  id: "away",
  routes: [
    playOperation({
      path: "/v1/runtime/visitors/away",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command" },
      handle: (server, request, note, right) =>
        visitorRead(server, request, note, right, {
          name: "visitorAway",
          ask: async (read, scope, context) => ({
            answer: { away: (await read(scope, context)) ?? null },
            ok: true,
          }),
        }),
    }),
  ],
};
