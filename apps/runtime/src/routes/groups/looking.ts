import { AuthorizationRefusedError } from "@clockgrove/application";
import { ContractDecodeError, decodeOpaqueId, record } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { citeItems, type PrivateRead, privateReads } from "../../guest-citations.js";
import type { GuestPerceptionQuery } from "../../guest-perceptions.js";
import { OBSERVE_GRANT } from "../../inspector.js";
import { decodeHistoryRequest, historyRequests } from "../../player-history.js";
import { displayLeader, type Leader } from "../../private-worlds.js";
import type { RuntimeScope } from "../../types.js";
import {
  isWorldWatcher,
  type PostgreSqlCommandOwner,
  type VisitorLook,
} from "../../world-commands.js";
import { warmMedia } from "../../world-media.js";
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
      stored?: boolean,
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

function identityQuery(request: Request, body: unknown) {
  const { revision, assists, recent, beforeAct, refusalId, ...scope } = record(body, "state");
  const history = decodeHistoryRequest({ assists, recent, beforeAct, refusalId });
  if (history) historyRequests.set(request, history);
  if (revision !== undefined && revision !== false && revision !== "stored")
    throw new ContractDecodeError("revision", "expected false or stored");
  return {
    scope,
    query: revision === "stored" ? ("stored" as const) : revision === undefined && !history,
  };
}

function stateQuery(request: Request, body: unknown) {
  const { consume, remember, ...fields } = record(body, "state");
  if (remember !== undefined && remember !== false)
    throw new ContractDecodeError("remember", "expected false");
  const { scope: raw, query: feed } = splitPerceptions(fields);
  const { scope, query: revision } = identityQuery(request, raw);
  if (
    consume !== undefined &&
    (consume !== true || feed || remember === false || revision !== true)
  )
    throw new ContractDecodeError("consume", "expected true on a current visit");
  if (feed && (remember === false || revision !== true))
    throw new ContractDecodeError("state", "history requires a current visit");
  return {
    scope,
    query: { revision, remember: remember !== false && revision === true, feed, consume },
  };
}

async function stateView(
  server: RouteServer,
  request: Request,
  scope: RuntimeScope,
  context: TrustedContext,
  remember: boolean,
  stored = false,
) {
  const read = requiredRead(server, "look");
  const internal = privateReads.get(request);
  let choices: import("../../turn-radio.js").TurnChoices | undefined;
  let snapshotLeader: Leader | null | undefined;
  const { premise, introductions, writers, ...answer } = await read(
    scope,
    context,
    remember,
    internal?.joining && internal.onWorld
      ? (world) => {
          choices = world.turnChoices as typeof choices;
          internal.onWorld?.(world);
        }
      : internal?.onWorld,
    (value) => {
      snapshotLeader = value;
    },
    internal?.news,
    internal?.targets,
    stored,
  );
  if (!answer.ok) return { answer, ok: false };
  if (internal?.joining)
    warmMedia(
      server.bindings.worldMedia,
      context,
      async () => choices ?? server.bindings.turnChoices?.(scope, context, {}),
    );
  if (internal && writers) internal.writers = writers;
  const leader =
    snapshotLeader === undefined
      ? await server.bindings.privateWorlds?.leader(scope, context)
      : displayLeader(snapshotLeader ?? undefined);
  // MCP claims the opening with unread perceptions.
  const opening =
    premise &&
    remember &&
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

// These operation names are registered only for play dispatch. They are absent
// from the HTTP route table. The place can combine sight and news in one snapshot.
playOperation({
  path: "sceneView",
  logs: "scene_observation_answered",
  right: { ...COMMAND, watchers: true },
  handle: (server, request, note, right) =>
    scopedRead(server, request, note, right, {
      ask: (scope, context) => stateView(server, request, scope, context, false),
    }),
});
playOperation({
  path: "perceptions",
  logs: "scene_observation_answered",
  right: { ...COMMAND, watchers: true },
  handle: (server, request, note, right) =>
    visitorRead(server, request, note, right, {
      name: "guestPerceptions",
      split: splitPerceptions,
      ask: async (read, scope, context, query) => ({
        ok: true,
        answer: await read(scope, context, query, historyRequests.get(request)),
      }),
    }),
});
playOperation({
  path: "commandContext",
  logs: "scene_observation_answered",
  right: COMMAND,
  handle: (server, request, note, right) =>
    scopedRead(server, request, note, right, {
      split: (body) => identityQuery(request, body),
      remember: (revision) => revision === true,
      ask: async (scope, context, revision) => ({
        ok: true,
        answer: await requiredRead(server, "visitorContext")(
          scope,
          context,
          revision,
          historyRequests.get(request),
        ),
      }),
    }),
});

/** One public scene response. Preparing a command must not claim an opening or move the feed. */
export const lookingRoutes: RouteGroup<"looking"> = {
  id: "looking",
  routes: [
    route({
      path: "/v1/runtime/visitors/state",
      logs: "scene_observation_answered",
      right: { ...COMMAND, watchers: true },
      handle: (server, request, note, right) =>
        scopedRead(server, request, note, right, {
          split: (body) => stateQuery(request, body),
          commandOnly: () => historyRequests.has(request),
          remember: (q) => q.remember,
          ask: async (scope, context, q) => {
            // A command-only player can see their location even when replaying
            // the first unread event would require a separate observation grant.
            const observe = context.grants.some((grant) => grant === OBSERVE_GRANT);
            if (!observe && (q.consume || q.feed))
              throw new AuthorizationRefusedError("perception read requires observation");
            const stored = q.revision !== true;
            const view = await stateView(server, request, scope, context, q.remember, stored);
            if (!view.ok && q.remember) return view;
            const feed = observe
              ? await requiredRead(server, "guestPerceptions")(
                  scope,
                  context,
                  q.feed ?? (q.consume ? undefined : { peek: true, stored }),
                )
              : undefined;
            // Catch-up for the view can advance the revision. Read the command
            // envelope last, without advancing the world a second time.
            const command = isWorldWatcher(context)
              ? undefined
              : await requiredRead(server, "visitorContext")(
                  scope,
                  context,
                  q.revision === false ? false : "stored",
                  historyRequests.get(request),
                );
            return {
              ok: true,
              answer: {
                ...view.answer,
                command,
                news: feed
                  ? { ...feed, items: citeItems(feed.items) }
                  : { version: 1, items: [], perceived: [], speech: [] },
              },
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
