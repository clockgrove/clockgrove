import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import type {
  readGuestPerceptions,
  readVisitorPage,
  VisitorEventQuery,
} from "../../guest-perceptions.js";
import { GUEST_PERCEPTIONS_ROUTE } from "../../guest-shared.js";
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
    /** A shared guest's perceptions since its last read (issue 1761). */
    guestPerceptions?(
      scope: RuntimeScope,
      context: TrustedContext,
      eventIds?: readonly string[],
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
    route({
      path: GUEST_PERCEPTIONS_ROUTE,
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command", watchers: true },
      handle: (server, request, note, right) =>
        visitorRead(server, request, note, right, {
          name: "guestPerceptions",
          split: splitEventIds,
          ask: async (read, scope, context, eventIds) => ({
            answer: await read(scope, context, eventIds),
            ok: true,
          }),
        }),
    }),
  ],
};

function splitEventIds(body: unknown): { scope: unknown; query: string[] | undefined } {
  if (typeof body !== "object" || body === null || !("eventIds" in body))
    return { scope: body, query: undefined };
  const { eventIds: ids, ...scope } = body;
  if (!Array.isArray(ids) || !ids.length)
    throw new ContractDecodeError("eventIds", "expected citations");
  return { scope, query: ids.map((id) => decodeOpaqueId(id, "EventId", "eventIds")) };
}
