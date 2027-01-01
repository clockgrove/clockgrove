import { ContractDecodeError, decodeOpaqueId, record } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { citeItems, type PrivateRead, privateReads, turnReads } from "../../guest-citations.js";
import type { GuestPerceptionQuery } from "../../guest-perceptions.js";
import { decodeHistoryRequest, historyRequests } from "../../player-history.js";
import { displayLeader, type Leader } from "../../private-worlds.js";
import type { RuntimeScope } from "../../types.js";
import type { PostgreSqlCommandOwner, VisitorLook } from "../../world-commands.js";
import { type RouteGroup, type RouteServer, route } from "../group.js";
import { playOperation } from "../play.js";
import { requiredRead, scopedRead, visitorRead } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteGroups {
    looking: true;
  }
}

declare module "../visitor-read.js" {
  interface VisitorReads {
    claimOpening?(scope: RuntimeScope, context: TrustedContext, opening: string): Promise<boolean>;
    look?(
      scope: RuntimeScope,
      context: TrustedContext,
      remember: boolean,
      onWorld?: PrivateRead["onWorld"],
      onLeader?: (leader: Leader | null) => void,
      news?: PrivateRead["news"],
      targets?: true,
    ): Promise<VisitorLook>;
    visitorContext?(
      scope: RuntimeScope,
      context: TrustedContext,
      revision: boolean | "stored",
      history?: Parameters<PostgreSqlCommandOwner["visitorContext"]>[3],
    ): ReturnType<PostgreSqlCommandOwner["visitorContext"]>;
    visitorMap?(
      scope: RuntimeScope,
      context: TrustedContext,
    ): ReturnType<PostgreSqlCommandOwner["visitorMap"]>;
    /** How time moves in the world a visitor or a watcher is in, and the acts it has for them. */
    visitorWorld?(
      scope: RuntimeScope,
      context: TrustedContext,
    ): ReturnType<PostgreSqlCommandOwner["visitorWorld"]>;
  }
}

const COMMAND = { grant: "runtime:world-command", access: "command" } as const;

function stateQuery(request: Request, body: unknown) {
  const { command, news, view, ...fields } = record(body, "state");
  for (const flag of [command, news, view])
    if (flag !== undefined && flag !== true)
      throw new ContractDecodeError("state", "expected true");
  const look = view === true || (!command && !news);
  const { scope: raw, query: feed } = news
    ? splitPerceptions(fields)
    : { scope: fields, query: undefined };
  let scope = raw;
  let revision: boolean | "stored" = true;
  if (command) {
    const {
      revision: given,
      assists,
      recent,
      beforeAct,
      refusalId,
      ...rest
    } = record(raw, "state");
    const history = decodeHistoryRequest({ assists, recent, beforeAct, refusalId });
    if (history) historyRequests.set(request, history);
    if (given !== undefined && given !== false && given !== "stored")
      throw new ContractDecodeError("revision", "expected false or stored");
    revision = given === undefined ? !history : given;
    scope = rest;
  }
  return { scope, query: { look, command: command === true, news: news === true, feed, revision } };
}

/** A scene can request several projections under one authorization. Read the
 * location before advancing unread items so a refused view never loses news. */
async function stateView(
  server: RouteServer,
  request: Request,
  scope: RuntimeScope,
  context: TrustedContext,
) {
  const read = requiredRead(server, "look");
  const internal = privateReads.get(request);
  let snapshotLeader: Leader | null | undefined;
  const { premise, introductions, writers, ...answer } = await read(
    scope,
    context,
    !request.headers.has("clockgrove-defer-opening"),
    internal?.onWorld,
    (value) => {
      snapshotLeader = value;
    },
    internal?.news,
    internal?.targets,
  );
  if (!answer.ok) return { answer, ok: false };
  if (internal && writers) internal.writers = writers;
  const leader =
    snapshotLeader === undefined
      ? await server.bindings.privateWorlds?.leader(scope, context)
      : displayLeader(snapshotLeader ?? undefined);
  // MCP claims the opening with unread perceptions.
  const opening =
    premise &&
    !request.headers.has("clockgrove-defer-opening") &&
    (await server.bindings.worldCommands?.claimOpening?.(scope, context, premise));
  const look = opening ? { opening: premise, ...answer } : answer;
  if (!leader || (!leader.self && introductions && !introductions.includes(leader.id)))
    return { answer: look, ok: true };
  const { id, name, self } = leader;
  const notice = "You lead this world. You can invite and remove players.";
  return {
    answer: { ...look, leader: { id, name, ...(self && { notice }) } },
    ok: true,
  };
}

/** What a visitor sees where they stand, and the map and context they act on. */
export const lookingRoutes: RouteGroup<"looking"> = {
  id: "looking",
  routes: [
    playOperation({
      path: "/v1/runtime/visitors/state",
      logs: "scene_observation_answered",
      right: { ...COMMAND, watchers: true },
      handle: (server, request, note, right) =>
        scopedRead(server, request, note, right, {
          split: (body) => stateQuery(request, body),
          commandOnly: (q) => q.command,
          remember: (q) => q.look || q.news || q.revision === true,
          ask: async (scope, context, q) => {
            const history = historyRequests.get(request);
            const command = q.command
              ? await requiredRead(server, "visitorContext")(scope, context, q.revision, history)
              : undefined;
            const view = q.look ? await stateView(server, request, scope, context) : undefined;
            if (view && !view.ok) return view;
            const feed = q.news
              ? await requiredRead(server, "guestPerceptions")(scope, context, q.feed, history)
              : undefined;
            const news =
              feed && !turnReads.has(request) ? { ...feed, items: citeItems(feed.items) } : feed;
            const parts = [command, view?.answer, news].filter((part) => part !== undefined);
            return {
              ok: true,
              answer: parts.length === 1 ? parts[0] : { command, view: view?.answer, news },
            };
          },
        }),
    }),
    route({
      path: "/v1/runtime/visitors/map",
      logs: "scene_observation_answered",
      right: COMMAND,
      handle: (server, request, note, right) =>
        visitorRead(server, request, note, right, {
          name: "visitorMap",
          ask: async (read, scope, context) => ({ answer: await read(scope, context), ok: true }),
        }),
    }),
    playOperation({
      path: "/v1/runtime/visitors/world",
      logs: "scene_observation_answered",
      right: { ...COMMAND, watchers: true },
      handle: (server, request, note, right) =>
        visitorRead(server, request, note, right, {
          name: "visitorWorld",
          ask: async (read, scope, context) => ({ answer: await read(scope, context), ok: true }),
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
