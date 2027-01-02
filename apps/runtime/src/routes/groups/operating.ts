import {
  encodeCanonicalNode,
  InspectorRateLimitedError,
  JournalRouteNotFoundError,
  RuntimeActionRateLimitedError,
  type RuntimeResponseCode,
} from "@clockgrove/application";
import { decodeWorldModeRequest } from "@clockgrove/contracts";
import {
  decodeRuntimeActionInput,
  decodeRuntimeStateInput,
  INSPECT_GRANT,
  OPERATE_GRANT,
  type RuntimeOperatorActionOutcome,
} from "../../inspector.js";
import { runRead } from "../audited-reads.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import { jsonResponse, type RequestNote, refusal } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    operating: true;
  }
}

/** The operator's view of the runtime, its repairs and the world's mode. */
export const operatingRoutes: RouteGroup<"operating"> = {
  id: "operating",
  routes: [
    route({
      path: "/v1/runtime/runtime-state",
      logs: "runtime_state_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: runtimeState,
    }),
    route({
      path: "/v1/runtime/actions",
      logs: "runtime_action_answered",
      right: { grant: OPERATE_GRANT },
      handle: runtimeAction,
    }),
    route({
      path: "/v1/runtime/world-mode",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT },
      handle: (server, request, note, right) =>
        runRead(server, request, note, right, decodeWorldModeRequest, server.bindings.worldModes),
    }),
  ],
};

/** An operator action's refusals by outcome; the actions done answer 200. */
const ACTION_REFUSALS: Readonly<
  Partial<Record<RuntimeOperatorActionOutcome, readonly [RuntimeResponseCode, number]>>
> = {
  "not-found": ["message_not_found", 404],
  "not-failed": ["publication_not_failed", 409],
  "not-published": ["message_not_published", 409],
  "already-near": ["owner_already_near", 409],
  "none-nearer": ["owner_none_nearer", 409],
  busy: ["owner_busy", 409],
};

/** The runtime-state view: the causal chain's grant, codes and audit, and 404 for no partition. */
function runtimeState(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodeRuntimeStateInput,
    invalid: "invalid_inspection_request",
    port: server.bindings.runtimeState,
    right,
    // No command names this read: its request ID is its own.
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (view) => {
      note.outcome = "read";
      return jsonResponse(encodeCanonicalNode(view));
    },
    refuse: (error) =>
      error instanceof JournalRouteNotFoundError
        ? refusal(note, "space_not_found", 404)
        : error instanceof InspectorRateLimitedError
          ? refusal(note, "inspection_rate_limited", 429)
          : undefined,
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "runtime_state_inspection_failed"],
  });
}

/** Publication repair, message replay and owner replacement under `runtime:world-operate`. */
function runtimeAction(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodeRuntimeActionInput,
    invalid: "invalid_runtime_action",
    port: server.bindings.operator,
    right,
    seed: (input) => input.messageId,
    ids: (input) => ({ ...input.scope, messageId: input.messageId }),
    answer: (outcome, input) => {
      const refused = ACTION_REFUSALS[outcome];
      if (refused !== undefined)
        return input.action === "replace-owner" && outcome === "not-found"
          ? refusal(note, "owner_not_found", 404)
          : refusal(note, refused[0], refused[1]);
      note.outcome = "committed";
      return jsonResponse({ action: input.action, messageId: input.messageId, outcome });
    },
    refuse: (error) =>
      error instanceof RuntimeActionRateLimitedError
        ? refusal(note, "runtime_action_rate_limited", 429)
        : undefined,
    unavailable: "runtime_action_unavailable",
    failed: ["runtime_action_failed", "runtime_action_failed"],
  });
}
