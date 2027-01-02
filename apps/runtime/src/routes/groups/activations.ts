import { AuthorizationRefusedError } from "@clockgrove/application";
import {
  ACTIVATION_ROUTES,
  type ActivationRoute,
  activationCall,
  activationRefusal,
} from "../../activation-routes.js";
import { CONVERSATION_REFUSAL_STATUS, ConversationRefusedError } from "../../conversations.js";
import { OBSERVE_GRANT } from "../../inspector.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import { jsonResponse, type RequestNote, readBoundedJson, readMetadata } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    activations: true;
  }
}

/** Actors' own activations: their settings, wakes and reports. */
export const activationsRoutes: RouteGroup<"activations"> = {
  id: "activations",
  routes: ACTIVATION_ROUTES.map((path) =>
    route({
      path,
      logs: "scene_observation_answered",
      right: {
        grant: path === "/v1/runtime/activations/inspect" ? OBSERVE_GRANT : "runtime:world-command",
      },
      handle: (server, request, note, right) => activation(server, request, note, right, path),
    }),
  ),
};

async function activation(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  route: ActivationRoute,
): Promise<Response> {
  try {
    const principal = await server.authenticator.authenticatePrincipal(request.clone());
    const call = activationCall(route, await readBoundedJson(request));
    const identified = { ...principal, scope: call.scope, commandId: undefined };
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...call.scope, ...metadata };
    const context = await server.authenticator.authorize(identified, metadata, right.grant);
    if (
      context.tenantId !== call.scope.tenantId ||
      context.worldId !== call.scope.worldId ||
      context.timelineId !== call.scope.timelineId ||
      context.spaceId !== call.scope.spaceId ||
      !context.privacyCeiling.allowedCategories.includes("conversation") ||
      context.personaId === undefined
    )
      throw new AuthorizationRefusedError("activation refused");
    if (
      route === "/v1/runtime/activations/triage-report" &&
      !context.privacyCeiling.allowedCategories.includes("operator_evidence")
    )
      throw new AuthorizationRefusedError("triage report refused");
    note.authorization = "authorized";
    const owners = server.bindings.activations;
    if (owners === undefined) {
      note.outcome = "unavailable";
      return jsonResponse({ error: "conversation_unavailable" }, 503);
    }
    const addressed = await server.addressed(
      call.scope,
      call.actorId,
      context,
      note,
      route === "/v1/runtime/activations/inspect" ||
        route === "/v1/runtime/activations/triage-report" ||
        route === "/v1/runtime/activations/moderation-report",
    );
    if (addressed instanceof Response) return addressed;
    const result = await call.run(owners, context, { ...context, personaId: context.personaId });
    note.outcome = "read";
    return jsonResponse(result);
  } catch (error) {
    const refused = activationRefusal(error);
    if (refused !== undefined) {
      note.outcome = "refused";
      return jsonResponse({ error: refused.error }, refused.status);
    }
    if (error instanceof ConversationRefusedError)
      return jsonResponse({ error: error.code }, CONVERSATION_REFUSAL_STATUS[error.code]);
    return server.observationRefusal(note, error);
  }
}
