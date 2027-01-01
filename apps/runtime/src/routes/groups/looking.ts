import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { type PrivateRead, privateReads } from "../../guest-citations.js";
import { decodeHistoryRequest, historyRequests } from "../../player-history.js";
import { displayLeader, type Leader } from "../../private-worlds.js";
import type { RuntimeScope } from "../../types.js";
import type { PostgreSqlCommandOwner, VisitorLook } from "../../world-commands.js";
import { type RouteGroup, route } from "../group.js";
import { playOperation } from "../play.js";
import { visitorRead } from "../visitor-read.js";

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

/** What a visitor sees where they stand, and the map and context they act on. */
export const lookingRoutes: RouteGroup<"looking"> = {
  id: "looking",
  routes: [
    playOperation({
      path: "/v1/runtime/visitors/look",
      logs: "scene_observation_answered",
      right: { ...COMMAND, watchers: true },
      handle: (server, request, note, right) =>
        visitorRead(server, request, note, right, {
          name: "look",
          ask: async (read, scope, context) => {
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
          },
        }),
    }),
    playOperation({
      path: "/v1/runtime/visitors/context",
      logs: "scene_observation_answered",
      right: COMMAND,
      handle: (server, request, note, right) =>
        visitorRead(server, request, note, right, {
          name: "visitorContext",
          // `revision: false` asks only who the caller is there, which no time lived through changes.
          split: (body): { scope: unknown; query: boolean | "stored" } => {
            const { revision, assists, recent, beforeAct, refusalId, ...scope } = (body ??
              {}) as Record<string, unknown>;
            const history = decodeHistoryRequest({ assists, recent, beforeAct, refusalId });
            if (history) {
              historyRequests.set(request, history);
              if (revision === undefined) return { scope, query: false };
            }
            return revision === false || revision === "stored"
              ? { scope, query: revision }
              : { scope: revision === undefined ? scope : { ...scope, revision }, query: true };
          },
          ask: async (read, scope, context, revision) => ({
            answer: await read(scope, context, revision, historyRequests.get(request)),
            ok: true,
          }),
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
