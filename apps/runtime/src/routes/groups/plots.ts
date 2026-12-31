import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import type { RuntimeScope } from "../../types.js";
import type { VisitorPlotQuery } from "../../visitor-plot.js";
import type { PostgreSqlCommandOwner } from "../../world-commands.js";
import { type RouteGroup } from "../group.js";
import { playOperation } from "../play.js";
import { visitorRead } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteGroups {
    plots: true;
  }
}

declare module "../visitor-read.js" {
  interface VisitorReads {
    /** A visitor's open plot and its away report (`play_look`). */
    visitorPlot?(
      scope: RuntimeScope,
      context: TrustedContext,
      query: VisitorPlotQuery,
    ): ReturnType<PostgreSqlCommandOwner["visitorPlot"]>;
  }
}

/** A visitor's plot. */
export const plotsRoutes: RouteGroup<"plots"> = {
  id: "plots",
  routes: [
    playOperation({
      path: "/v1/runtime/visitors/plot",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command" },
      handle: (server, request, note, right) =>
        visitorRead<"visitorPlot", VisitorPlotQuery>(server, request, note, right, {
          name: "visitorPlot",
          scopeApart: true,
          ask: async (read, scope, context, { plotId, since }) => {
            const answer = await read(scope, context, { plotId, since });
            return { answer, ok: answer.ok };
          },
        }),
    }),
  ],
};
