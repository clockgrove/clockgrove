import {
  IngestionRequestConflictError,
  IngestionRequestNotDeletableError,
  IngestionRequestNotFoundError,
  IngestionRequestRefusedError,
  IngestionSourceLimitError,
  InspectorRateLimitedError,
  WORLD_INGEST_GRANT,
} from "@clockgrove/application";
import {
  decodeIngestionDeletion,
  decodeIngestionRequest,
  INGESTION_MAX_REQUEST_BYTES,
  IngestionAudioTooLongError,
  IngestionMediaTypeError,
  IngestionSourceTooLargeError,
} from "@clockgrove/contracts";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import { jsonResponse, type RequestNote, refusal } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    ingestion: true;
  }
}

/** Sources a world takes in, and their deletion by who sent them. */
export const ingestionRoutes: RouteGroup<"ingestion"> = {
  id: "ingestion",
  routes: [
    route({
      path: "/v1/runtime/ingestion/requests",
      logs: "runtime_action_answered",
      right: { grant: WORLD_INGEST_GRANT },
      handle: ingestionRequest,
    }),
    route({
      path: "/v1/runtime/ingestion/deletions",
      logs: "runtime_action_answered",
      right: { grant: WORLD_INGEST_GRANT },
      handle: ingestionDeletion,
    }),
  ],
};

/**
 * A source ingestion request under `runtime:world-ingest`: 202 with the request's ID and state. A
 * refused media type or oversized source is answered by its own code and writes nothing.
 */
function ingestionRequest(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodeIngestionRequest,
    invalid: "invalid_ingestion_request",
    decodeRefusal: (error) =>
      error instanceof IngestionMediaTypeError
        ? refusal(note, "unsupported_media_type", 415)
        : error instanceof IngestionSourceTooLargeError
          ? refusal(note, "source_too_large", 413)
          : undefined,
    // Read once, within the bound, after the session is verified and before it is parsed or the grant checked.
    maxBodyBytes: INGESTION_MAX_REQUEST_BYTES,
    tooLarge: () => refusal(note, "source_too_large", 413),
    port: server.bindings.ingestion,
    right,
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (accepted) => {
      note.outcome = "committed";
      return jsonResponse(accepted, 202);
    },
    refuse: (error) => {
      if (error instanceof IngestionAudioTooLongError) return refusal(note, "audio_too_long", 413);
      if (error instanceof IngestionMediaTypeError)
        return refusal(note, "unsupported_media_type", 415);
      if (error instanceof IngestionRequestConflictError)
        return refusal(note, "ingestion_request_conflict", 409);
      if (error instanceof IngestionRequestRefusedError) {
        note.authorization = "denied";
        return refusal(note, "authorization_refused", 403);
      }
      if (error instanceof IngestionSourceLimitError)
        return refusal(note, "world_source_limit_reached", 429);
      if (error instanceof InspectorRateLimitedError)
        return refusal(note, "inspection_rate_limited", 429);
      return undefined;
    },
    unavailable: "inspector_unavailable",
    failed: ["runtime_action_failed", "runtime_action_failed"],
  });
}

/**
 * The requester's order to delete one of its sources, under `runtime:world-ingest`: 202 with the
 * request's ID and state; its Workflow then moves it to `deleted` and tombstones its artifact.
 */
function ingestionDeletion(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodeIngestionDeletion,
    invalid: "invalid_ingestion_deletion",
    port: server.bindings.ingestionDeletion,
    right,
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (accepted) => {
      note.outcome = "committed";
      return jsonResponse(accepted, 202);
    },
    refuse: (error) => {
      if (error instanceof IngestionRequestNotFoundError)
        return refusal(note, "ingestion_request_not_found", 404);
      if (error instanceof IngestionRequestNotDeletableError)
        return refusal(note, "ingestion_request_not_deletable", 409);
      if (error instanceof IngestionRequestRefusedError) {
        note.authorization = "denied";
        return refusal(note, "authorization_refused", 403);
      }
      if (error instanceof InspectorRateLimitedError)
        return refusal(note, "inspection_rate_limited", 429);
      return undefined;
    },
    unavailable: "inspector_unavailable",
    failed: ["runtime_action_failed", "runtime_action_failed"],
  });
}
