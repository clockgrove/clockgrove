import { AuthorizationRefusedError, JournalRouteNotFoundError } from "@clockgrove/application";
import {
  CommandIdempotencyInvariantError,
  decodeGiftRequest,
  decodeInfluenceRequest,
  type PrincipalId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import { nowDate } from "../../clock.js";
import {
  type ResourceIntent,
  resourceCommand,
  resourceCommandId,
  resourceReceipt,
} from "../../interactions.js";
import { type PreparedBuiltCommand, WorldOwnerUnavailableError } from "../../world-commands.js";
import { type RouteGroup, type RouteServer, route } from "../group.js";
import {
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  worldResultStatus,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    gifts: true;
  }
}

/** Influence spent and gifts given, each a command the server builds. */
export const giftsRoutes: RouteGroup<"gifts"> = {
  id: "gifts",
  routes: [
    route({
      path: "/v1/runtime/influence",
      logs: "world_command_answered",
      right: { checks: "command" },
      handle: (server, request, note) => resourceIntent(server, request, note, "influence"),
    }),
    route({
      path: "/v1/runtime/gift",
      logs: "world_command_answered",
      right: { checks: "command" },
      handle: (server, request, note) => resourceIntent(server, request, note, "gift"),
    }),
  ],
};

function resourceIntent(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  kind: ResourceIntent["kind"],
): Promise<Response> {
  let intent: ResourceIntent;
  let principalId: PrincipalId;
  return server.submitWorldCommand(
    request,
    note,
    async (identified) => {
      const body: unknown = await readBoundedJson(request);
      intent =
        kind === "gift"
          ? { kind, request: decodeGiftRequest(body) }
          : { kind, request: decodeInfluenceRequest(body) };
      principalId = identified.principalId;
      const prepareBuilt = server.bindings.worldCommands?.prepareBuilt;
      if (prepareBuilt === undefined) throw new WorldOwnerUnavailableError();
      const metadata = readMetadata(identified.correlationHeader);
      const issuedAt = nowDate().toISOString();
      const commandId = resourceCommandId(intent, identified.principalId);
      let prepared: PreparedBuiltCommand;
      try {
        prepared = await prepareBuilt(
          intent.request.scope,
          identified.principalId,
          commandId,
          (fields) =>
            resourceCommand(intent, identified.principalId, {
              epochs: fields.epochs,
              context: fields.context ?? metadata,
              issuedAt: fields.issuedAt ?? issuedAt,
            }),
          {
            correlationId: metadata.correlationId,
            externalIdentityId: identified.identity.externalIdentityId,
          },
        );
      } catch (error) {
        if (
          !(error instanceof JournalRouteNotFoundError) &&
          !(error instanceof CommandIdempotencyInvariantError)
        )
          throw error;
        return { resourceError: error, commandId, metadata };
      }
      if (prepared.input === undefined)
        throw new AuthorizationRefusedError("tenant membership required");
      if (!prepared.ready && prepared.stored === undefined)
        return { resourceError: "world_not_ready" as const, commandId, metadata };
      return { input: prepared.input, prepared };
    },
    (result, replayed, personaId) => {
      note.outcome = replayed ?? result.outcome;
      if (result.value.status === "committed") note.revision = result.value.revision;
      const receipt = resourceReceipt(intent, result, {
        principalId,
        personaId:
          personaId ??
          (result.events[0]?.attribution as { personaId?: WorldPersonaId } | undefined)
            ?.personaId ??
          null,
      });
      return jsonResponse(receipt, worldResultStatus(result));
    },
  );
}
