import { ContractDecodeError, decodeObservationRequest } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { guestLabel } from "@clockgrove/domain";
import { privateReads } from "../../guest-citations.js";
import { WorldOwnerUnavailableError } from "../../world-commands.js";
import { type RouteGroup } from "../group.js";
import { playOperation } from "../play.js";
import { jsonResponse, readBoundedJson, readMetadata } from "../requests.js";

declare module "../group.js" {
  interface RouteBindings {
    readonly playerMutes?: (
      context: TrustedContext,
      change?: { personId: string; muted: boolean },
    ) => Promise<readonly { principalId: string; id: string; name: string | null }[] | undefined>;
  }
  interface RouteGroups {
    mutes: true;
  }
}

/** The authenticated listener's preferences. No world command or public event is emitted. */
export const mutesRoutes: RouteGroup<"mutes"> = {
  id: "mutes",
  routes: [
    playOperation({
      path: "/v1/runtime/visitors/mutes",
      logs: "runtime_action_answered",
      right: { grant: "runtime:world-command", access: "command" },
      async handle(server, request, note, right) {
        try {
          let change: { personId: string; muted: boolean } | undefined;
          const identified = await server.authenticator.identifyWith(request, async () => {
            const { scope, personId, muted, ...rest } = ((await readBoundedJson(request)) ??
              {}) as Record<string, unknown>;
            if (Object.keys(rest).length)
              throw new ContractDecodeError(
                "body",
                "expected scope and optional personId and muted",
              );
            if (personId !== undefined || muted !== undefined) {
              if (typeof personId !== "string" || !personId.trim() || typeof muted !== "boolean")
                throw new ContractDecodeError("body", "expected personId and muted");
              change = { personId, muted };
            }
            const { version: _version, ...named } = decodeObservationRequest(scope);
            return named;
          });
          const metadata = readMetadata(identified.correlationHeader);
          const context = await server.authenticator.authorize(
            identified,
            metadata,
            right.grant,
            right.access,
          );
          note.ids = {
            ...metadata,
            tenantId: context.tenantId,
            worldId: context.worldId,
            timelineId: context.timelineId,
            spaceId: context.spaceId,
          };
          note.authorization = "authorized";
          if (!server.bindings.playerMutes) throw new WorldOwnerUnavailableError();
          const list = await server.bindings.playerMutes(context, change);
          const internal = privateReads.get(request);
          if (internal && list) internal.muted = new Set(list.map((row) => row.principalId));
          note.outcome = !list ? "refused" : change ? "committed" : "read";
          return jsonResponse(
            list
              ? {
                  private: true,
                  muted: list.map(({ id, name }) => ({
                    id,
                    name: name ?? guestLabel(id) ?? "A visitor",
                  })),
                }
              : {
                  error: "unknown-id",
                  reason: "Choose another player by their id in play_look.",
                },
            list ? 200 : 422,
            { "cache-control": "no-store" },
          );
        } catch (error) {
          return server.worldCommandFailure(note, error, true, true);
        }
      },
    }),
  ],
};
