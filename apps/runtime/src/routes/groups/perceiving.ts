import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import type {
  GuestPerceptionQuery,
  readGuestPerceptions,
  readVisitorPage,
  VisitorEventQuery,
} from "../../guest-perceptions.js";
import type { RuntimeScope } from "../../types.js";
import { type RouteGroup, route } from "../group.js";
import { visitorRead } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteGroups {
    perceiving: true;
  }
}

declare module "../visitor-read.js" {
  interface VisitorReads {
    visitorEvents?(
      scope: RuntimeScope,
      context: TrustedContext,
      query: VisitorEventQuery,
    ): ReturnType<typeof readVisitorPage>;
    /** A shared guest's perceptions since its last read (issue 1761), or those it reads `again`. */
    guestPerceptions?(
      scope: RuntimeScope,
      context: TrustedContext,
      again?: GuestPerceptionQuery,
      history?: Parameters<typeof readGuestPerceptions>[6],
    ): ReturnType<typeof readGuestPerceptions>;
  }
}

/** What a visitor has perceived. */
export const perceivingRoutes: RouteGroup<"perceiving"> = {
  id: "perceiving",
  routes: [
    route({
      path: "/v1/runtime/visitors/events",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command" },
      handle: (server, request, note, right) =>
        visitorRead<"visitorEvents", VisitorEventQuery>(server, request, note, right, {
          name: "visitorEvents",
          scopeApart: true,
          ask: async (read, scope, context, query) => ({
            answer: await read(scope, context, query),
            ok: true,
          }),
        }),
    }),
  ],
};
