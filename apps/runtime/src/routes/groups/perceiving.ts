import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import type {
  GuestReread,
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
    /** A shared guest's perceptions since its last read (issue 1761), or those it reads `again`. */
    guestPerceptions?(
      scope: RuntimeScope,
      context: TrustedContext,
      again?: GuestReread,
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
          split: splitReread,
          ask: async (read, scope, context, again) => ({
            answer: await read(scope, context, again),
            ok: true,
          }),
        }),
    }),
  ],
};

/** The most of a guest's latest perceptions one read gives; a decision of issue 2187. */
const MAX_LATEST = 100;

function splitReread(body: unknown): { scope: unknown; query: GuestReread | undefined } {
  if (typeof body !== "object" || body === null) return { scope: body, query: undefined };
  const { eventIds: ids, latest, changedThing, ...scope } = body as Record<string, unknown>;
  if (changedThing !== undefined) {
    if (ids !== undefined || latest !== undefined)
      throw new ContractDecodeError("changedThing", "expected one thing");
    return {
      scope,
      query: { changedThing: decodeOpaqueId(changedThing, "ObjectId", "changedThing") },
    };
  }
  if (ids !== undefined) {
    if (!Array.isArray(ids) || !ids.length || latest !== undefined)
      throw new ContractDecodeError("eventIds", "expected citations");
    const eventIds = ids.map((id) => decodeOpaqueId(id, "EventId", "eventIds"));
    return { scope, query: { eventIds } };
  }
  if (latest === undefined) return { scope, query: undefined };
  if (typeof latest !== "number" || !Number.isInteger(latest) || latest < 1 || latest > MAX_LATEST)
    throw new ContractDecodeError("latest", `expected 1 to ${MAX_LATEST}`);
  return { scope, query: { latest } };
}
