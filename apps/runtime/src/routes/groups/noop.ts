import {
  AuthenticationRefusedError,
  AuthorizationRefusedError,
  CanonicalNodeError,
  isTrustedId,
  JournalRevisionConflictError,
  JournalRouteNotFoundError,
  PartitionStateIntegrityError,
  runtimeLogRecord,
} from "@clockgrove/application";
import {
  CommandIdempotencyInvariantError,
  ContractDecodeError,
  decodeRuntimeNoOpRequest,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { currentTrace } from "@clockgrove/persistence";
import {
  AUTHORIZATION_REFUSED_RESULT,
  type NoOpRequestMetadata,
  recordNoOpDenial,
  SpaceDO,
  StoredRejectionError,
  storedNoOpOutcome,
} from "../../owners.js";
import { runtimeRouteName } from "../../routing.js";
import {
  type NoOpResponse,
  RuntimeEpochConflictError,
  RuntimeRouteNotFoundError,
  type RuntimeScope,
} from "../../types.js";
import {
  runtimeFailureClass,
  WorldOwnerFailedError,
  WorldOwnerUnavailableError,
} from "../../world-commands.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  assertContextScope,
  authenticationRefusal,
  BodyTooLargeError,
  failure,
  jsonResponse,
  loggableIds,
  type RequestNote,
  readBoundedJson,
  refusal,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    noop: true;
  }
}

/** The no-op command, which proves a space's owner and journal answer. */
export const noopRoutes: RouteGroup<"noop"> = {
  id: "noop",
  routes: [
    route({
      path: "/v1/runtime/no-op",
      logs: "noop_command_answered",
      right: { grant: "runtime:no-op" },
      handle: noOpCommand,
    }),
  ],
};

interface DecodedNoOpRequest {
  readonly scope: RuntimeScope;
  readonly command: Parameters<SpaceDO["submitNoOp"]>[1];
}

function decodeNoOpRequest(value: unknown): DecodedNoOpRequest {
  const input = decodeRuntimeNoOpRequest(value);
  // Trusted IDs are minted only by application code; a client may not choose one, so it can never
  // take a trusted command's receipt or event ID. Such a request is not a runtime command.
  if (isTrustedId(input.commandId)) {
    throw new ContractDecodeError("request.commandId", "reserved for trusted commands");
  }
  if (isTrustedId(input.eventId)) {
    throw new ContractDecodeError("request.eventId", "reserved for trusted events");
  }
  return {
    scope: {
      tenantId: input.tenantId,
      worldId: input.worldId,
      timelineId: input.timelineId,
      spaceId: input.spaceId,
    },
    command: {
      commandId: input.commandId,
      actionId: input.actionId,
      eventId: input.eventId,
      authorityDecisionId: input.authorityDecisionId,
      epochs: {
        routingEpoch: BigInt(input.routingEpoch),
        authorityEpoch: BigInt(input.authorityEpoch),
      },
      expectedProjectionRevision: BigInt(input.expectedProjectionRevision),
      issuedAt: input.issuedAt,
    },
  };
}

function encodeNoOpResponse(result: NoOpResponse): Record<string, unknown> {
  return { ...result };
}

async function noOpCommand(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  let input: DecodedNoOpRequest | undefined;
  let metadata: NoOpRequestMetadata | undefined;
  try {
    // Authentication refusals (401) happen here and are never recorded.
    const identified = await server.authenticator.identify(request.clone());
    let undecodable: unknown;
    try {
      input = decodeNoOpRequest(await readBoundedJson(request));
    } catch (error) {
      undecodable = error;
    }
    if (input === undefined) {
      // Not a runtime command: authorization keeps its status and nothing is recorded.
      await server.authenticator.authorize(identified, undefined, right.grant);
      throw undecodable;
    }
    metadata = server.authenticator.metadata(identified);
    note.ids = { ...input.scope, ...metadata, commandId: input.command.commandId };
    note.routingEpoch = input.command.epochs.routingEpoch;
    const journal = server.bindings.journal;
    // An exact retry of a decided command returns its stored outcome without deciding again.
    const stored =
      journal === undefined
        ? undefined
        : await storedNoOpOutcome(
            journal,
            input.scope,
            identified.principalId,
            metadata,
            input.command,
          );
    if (stored !== undefined) {
      note.outcome = "replayed";
      return stored.status === "rejected"
        ? jsonResponse(stored.result.value, 403)
        : jsonResponse(encodeNoOpResponse(stored.result.value as NoOpResponse));
    }
    let context: TrustedContext;
    try {
      context = await server.authenticator.authorize(identified, metadata, right.grant);
    } catch (error) {
      if (
        error instanceof AuthorizationRefusedError &&
        error.denial !== undefined &&
        journal !== undefined
      ) {
        // A recorded denial is a new rejected receipt, as for world commands; else a refusal.
        const recorded = await recordNoOpDenial(
          journal,
          input.scope,
          identified.principalId,
          metadata,
          input.command,
          error.denial,
        );
        if (recorded) note.outcome = "rejected";
      }
      throw error;
    }
    note.authorization = "authorized";
    assertContextScope(context, input.scope);
    const routeName = await runtimeRouteName("space", input.scope);
    const owner = server.bindings.getSpace(routeName, input.scope);
    const initialized = await owner.initialize(context);
    const result = await owner.submitNoOp(context, input.command, initialized.disposition);
    note.outcome = "committed";
    return jsonResponse(encodeNoOpResponse(result));
  } catch (error) {
    if (error instanceof StoredRejectionError) {
      note.outcome = "replayed";
      return jsonResponse(error.value, 403);
    }
    // The no-op probe has only its authentication refusal until a command is decoded.
    if (
      error instanceof AuthenticationRefusedError ||
      (input === undefined && runtimeFailureClass(error) === "database_unavailable")
    ) {
      note.authorization = "unauthenticated";
      return authenticationRefusal(note, error);
    }
    if (error instanceof AuthorizationRefusedError) {
      note.authorization = "denied";
      note.code = "authorization_refused";
      return jsonResponse(AUTHORIZATION_REFUSED_RESULT, 403);
    }
    if (error instanceof BodyTooLargeError) return refusal(note, "request_too_large", 413);
    if (
      input === undefined &&
      (error instanceof ContractDecodeError ||
        error instanceof CanonicalNodeError ||
        error instanceof SyntaxError)
    )
      return refusal(note, "invalid_noop_command", 400);
    if (error instanceof RuntimeEpochConflictError)
      return failure(note, error, "stale_epoch", 409, { kind: error.kind });
    if (error instanceof JournalRevisionConflictError)
      return failure(note, error, "noop_command_conflict", 409, { kind: error.kind });
    if (error instanceof CommandIdempotencyInvariantError)
      return failure(note, error, "command_id_reused", 409);
    if (error instanceof RuntimeRouteNotFoundError || error instanceof JournalRouteNotFoundError)
      return refusal(note, "space_not_found", 404);
    if (error instanceof PartitionStateIntegrityError)
      return failure(note, error, "durable_state_corrupt", 500);
    if (
      error instanceof WorldOwnerUnavailableError ||
      runtimeFailureClass(error) === "database_unavailable"
    )
      return failure(note, error, "owner_unavailable", 503);
    // The cause stays in the server log; the response names only the stable code. A relayed
    // owner failure was logged by the owner that caught it.
    const response = failure(note, error, "noop_command_failed", 500);
    if (!(error instanceof WorldOwnerFailedError))
      server.logger.log(
        runtimeLogRecord(
          "error",
          "noop_command_failed",
          {
            ...loggableIds(note.ids, note.callerIds),
            traceId: currentTrace()?.traceId,
            failureClass: note.failureClass,
          },
          error,
        ),
      );
    return response;
  }
}
