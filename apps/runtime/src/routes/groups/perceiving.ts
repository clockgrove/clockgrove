import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { citeItems, turnReads } from "../../guest-citations.js";
import type {
  GuestPerceptionQuery,
  readGuestPerceptions,
  readVisitorPage,
  VisitorEventQuery,
} from "../../guest-perceptions.js";
import { GUEST_PERCEPTIONS_ROUTE } from "../../guest-shared.js";
import { historyRequests } from "../../player-history.js";
import type { RuntimeScope } from "../../types.js";
import { type RouteGroup, route } from "../group.js";
import { playOperation } from "../play.js";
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
    playOperation({
      path: GUEST_PERCEPTIONS_ROUTE,
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command", watchers: true },
      handle: (server, request, note, right) =>
        visitorRead(server, request, note, right, {
          name: "guestPerceptions",
          split: splitPerceptions,
          ask: async (read, scope, context, again) => {
            const answer = await read(scope, context, again, historyRequests.get(request));
            return {
              answer: turnReads.has(request)
                ? answer
                : { ...answer, items: citeItems(answer.items) },
              ok: true,
            };
          },
        }),
    }),
  ],
};

/** The most of a guest's latest perceptions one read gives; a decision of issue 2187. */
const MAX_LATEST = 100;

function splitPerceptions(body: unknown): {
  scope: unknown;
  query: GuestPerceptionQuery | undefined;
} {
  if (typeof body !== "object" || body === null) return { scope: body, query: undefined };
  const {
    eventIds: ids,
    after,
    latest,
    attempts,
    at,
    before,
    changedThings,
    entering,
    ...scope
  } = body as Record<string, unknown>;
  if (
    attempts !== undefined &&
    (attempts !== true || latest === undefined || before !== undefined || at !== undefined)
  )
    throw new ContractDecodeError("attempts", "expected true with the latest page");
  if (at !== undefined && (before !== undefined || latest === undefined || typeof at !== "string"))
    throw new ContractDecodeError("at", "expected a recap event or last with latest");
  if (
    before !== undefined &&
    (latest === undefined ||
      typeof before !== "string" ||
      !/^[1-9]\d*$/u.test(before) ||
      !Number.isSafeInteger(Number(before)))
  )
    throw new ContractDecodeError("before", "expected an earlier position with latest");
  if (after !== undefined) {
    if (
      typeof after !== "number" ||
      !Number.isSafeInteger(after) ||
      after < 0 ||
      [entering, ids, latest, changedThings].some((value) => value !== undefined)
    )
      throw new ContractDecodeError("after", "expected a nonnegative position alone");
    return { scope, query: { after } };
  }
  if (entering !== undefined) {
    if (
      entering !== true ||
      ids !== undefined ||
      latest !== undefined ||
      changedThings !== undefined
    )
      throw new ContractDecodeError("entering", "expected true alone");
    return { scope, query: { entering } };
  }
  if (changedThings !== undefined) {
    if (
      !Array.isArray(changedThings) ||
      !changedThings.length ||
      ids !== undefined ||
      latest !== undefined
    )
      throw new ContractDecodeError("changedThings", "expected thing ids");
    return {
      scope,
      query: {
        changedThings: changedThings.map((id) => decodeOpaqueId(id, "ObjectId", "changedThings")),
      },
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
  return {
    scope,
    query: {
      latest,
      ...(attempts === true && { attempts }),
      ...(at !== undefined && { at: at === "last" ? at : decodeOpaqueId(at, "EventId", "at") }),
      ...(before !== undefined && { before: Number(before) }),
    },
  };
}
