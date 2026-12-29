import { InspectorRateLimitedError } from "@clockgrove/application";
import {
  decodeActorMuteRequest,
  decodeContextInspectRequest,
  decodeDecisionCognitionRequest,
  decodeDocumentChangeRequest,
  decodeDocumentReadRequest,
} from "@clockgrove/contracts";
import { decodeActorHouseholdInput } from "../../actor-household.js";
import { ActorMuteTargetNotFoundError, GOVERN_GRANT } from "../../cognition.js";
import { INSPECT_GRANT } from "../../inspector.js";
import { decodeResidentBeliefsInput } from "../../resident-beliefs.js";
import { cognitionRead } from "../audited-reads.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import { jsonResponse, type RequestNote, refusal } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    cognition: true;
  }
}

/** An actor's recorded cognition, and an operator's changes to its documents and mutes. */
export const cognitionRoutes: RouteGroup<"cognition"> = {
  id: "cognition",
  routes: [
    route({
      path: "/v1/runtime/context/inspect",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "recorded-read" },
      handle: (server, request, note, right) =>
        cognitionRead(
          server,
          request,
          note,
          right,
          decodeContextInspectRequest,
          server.bindings.cognition?.context,
        ),
    }),
    route({
      path: "/v1/runtime/actor-documents/read",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "recorded-read" },
      handle: (server, request, note, right) =>
        cognitionRead(
          server,
          request,
          note,
          right,
          decodeDocumentReadRequest,
          server.bindings.cognition?.read,
        ),
    }),
    route({
      path: "/v1/runtime/decision-cognition",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "recorded-read" },
      handle: (server, request, note, right) =>
        cognitionRead(
          server,
          request,
          note,
          right,
          decodeDecisionCognitionRequest,
          server.bindings.decisionCognition,
        ),
    }),
    route({
      path: "/v1/runtime/residents/beliefs",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "recorded-read" },
      handle: (server, request, note, right) =>
        cognitionRead(
          server,
          request,
          note,
          right,
          decodeResidentBeliefsInput,
          server.bindings.residentBeliefs,
        ),
    }),
    route({
      path: "/v1/runtime/actor-documents/change",
      logs: "runtime_action_answered",
      right: { grant: GOVERN_GRANT },
      handle: documentChange,
    }),
    route({
      path: "/v1/runtime/actor-mute",
      logs: "runtime_action_answered",
      right: { grant: GOVERN_GRANT },
      handle: actorMute,
    }),
    route({
      path: "/v1/runtime/actors/household",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "recorded-read" },
      handle: (server, request, note, right) =>
        cognitionRead(
          server,
          request,
          note,
          right,
          decodeActorHouseholdInput,
          server.bindings.actorHousehold,
        ),
    }),
    route({
      path: "/v1/runtime/actor-documents/change",
      logs: "runtime_action_answered",
      right: { grant: GOVERN_GRANT },
      handle: documentChange,
    }),
    route({
      path: "/v1/runtime/actor-mute",
      logs: "runtime_action_answered",
      right: { grant: GOVERN_GRANT },
      handle: actorMute,
    }),
  ],
};

/**
 * An operator change set under `runtime:actor-govern`. A refused change set answers 409 with its
 * code and the operation that caused it; nothing of it was written but its refusal evidence.
 */
function documentChange(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodeDocumentChangeRequest,
    invalid: "invalid_inspection_request",
    port: server.bindings.cognition?.change,
    right,
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (outcome) => {
      if (outcome.status === "refused") {
        note.outcome = "conflict";
        return jsonResponse(
          { error: outcome.code, changeSetId: outcome.changeSetId, operation: outcome.operation },
          409,
        );
      }
      note.outcome = "committed";
      return jsonResponse(outcome);
    },
    refuse: (error) =>
      error instanceof InspectorRateLimitedError
        ? refusal(note, "inspection_rate_limited", 429)
        : undefined,
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "runtime_action_failed"],
  });
}

/**
 * An operator's mute of an actor or one conversation of it under `runtime:actor-govern` (issue
 * 374, G8): answers the mute as it now stands. A session that is not the actor's answers 404.
 */
function actorMute(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodeActorMuteRequest,
    invalid: "invalid_inspection_request",
    port: server.bindings.cognition?.mute,
    right,
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (view) => {
      note.outcome = "committed";
      return jsonResponse(view);
    },
    refuse: (error) =>
      error instanceof ActorMuteTargetNotFoundError
        ? refusal(note, "conversation_not_found", 404)
        : error instanceof InspectorRateLimitedError
          ? refusal(note, "inspection_rate_limited", 429)
          : undefined,
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "runtime_action_failed"],
  });
}
