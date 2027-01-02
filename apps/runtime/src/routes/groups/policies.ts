import { GOVERN_GRANT } from "../../cognition.js";
import { INSPECT_GRANT } from "../../inspector.js";
import {
  decodePolicyBindingRetireRequest,
  decodePolicyBindingsRequest,
  PolicyBindingNotFoundError,
} from "../../policy-bindings.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import { jsonResponse, type RequestNote, refusal } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    policies: true;
  }
}

/** The policies bound to actors. */
export const policiesRoutes: RouteGroup<"policies"> = {
  id: "policies",
  routes: [
    route({
      path: "/v1/runtime/policy-bindings",
      logs: "runtime_action_answered",
      right: { grant: INSPECT_GRANT, access: "recorded-read" },
      handle: policyBindings,
    }),
    route({
      path: "/v1/runtime/policy-binding-retire",
      logs: "runtime_action_answered",
      right: { grant: GOVERN_GRANT },
      handle: policyBindingRetire,
    }),
  ],
};

function policyBindings(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodePolicyBindingsRequest,
    invalid: "invalid_inspection_request",
    port: server.bindings.policyBindings,
    right,
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (view) => {
      note.outcome = "committed";
      return jsonResponse(view);
    },
    refuse: (error) =>
      error instanceof PolicyBindingNotFoundError
        ? refusal(note, "policy_binding_not_found", 404)
        : undefined,
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "runtime_action_failed"],
  });
}

function policyBindingRetire(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodePolicyBindingRetireRequest,
    invalid: "invalid_inspection_request",
    port: server.bindings.policyBindingRetire,
    right,
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (view) => {
      note.outcome = "committed";
      return jsonResponse(view);
    },
    refuse: (error) =>
      error instanceof PolicyBindingNotFoundError
        ? refusal(note, "policy_binding_not_found", 404)
        : undefined,
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "runtime_action_failed"],
  });
}
