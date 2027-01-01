import {
  AuthenticationRefusedError,
  AuthorizationRefusedError,
  TokenRefusedError,
} from "@clockgrove/application";
import {
  type BrowserScope,
  CONNECTION_TICKET_ROUTE,
  ContractDecodeError,
  decodeBrowserScope,
  decodeChangeViewedSpace,
  decodeConnectionTicketRequest,
  decodeOpaqueId,
  decodeSceneInterest,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
} from "@clockgrove/contracts";
import { signConnectionTicket, verifyConnectionTicket } from "../../connection-tickets.js";
import { INSPECT_GRANT, OBSERVE_GRANT } from "../../inspector.js";
import {
  authenticationRefusalBody,
  authenticationRefusalStatus,
} from "../../trusted-composition.js";
import { RuntimeRouteNotFoundError } from "../../types.js";
import { runtimeFailureClass } from "../../world-commands.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  refusal,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    scene: true;
  }
}

/** The scene stream: its ticket, its join and the space it follows. */
export const sceneRoutes: RouteGroup<"scene"> = {
  id: "scene",
  routes: [
    route({
      path: CONNECTION_TICKET_ROUTE,
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: connectionTicket,
    }),
    route({
      method: "GET",
      path: "/v1/projection",
      logs: null,
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: joinScene,
    }),
    route({
      path: "/v1/runtime/viewed-space",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: changeViewedSpace,
    }),
  ],
};

/**
 * Exchanges a bearer token for a connection ticket to one scope's scene stream, under the observe
 * grant. Only the scope and closed codes reach the log; never the token or the ticket.
 */
async function connectionTicket(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  try {
    const identified = await server.authenticator.identifyWith(request, async () =>
      decodeConnectionTicketRequest(await readBoundedJson(request)),
    );
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...identified.scope, ...metadata };
    await server.authenticator.authorize(identified, metadata, right.grant, right.access);
    note.authorization = "authorized";
    const tickets = server.bindings.connectionTickets;
    if (tickets === undefined) {
      note.outcome = "unavailable";
      return jsonResponse({ error: "scene_unavailable" }, 503);
    }
    const ticket = await signConnectionTicket(tickets.secret, {
      identity: identified.identity,
      scope: identified.scope,
    });
    note.outcome = "read";
    return jsonResponse(ticket, 200, { "cache-control": "no-store" });
  } catch (error) {
    if (error instanceof ContractDecodeError || error instanceof SyntaxError) {
      note.outcome = "refused";
      return jsonResponse({ error: "invalid_scene_scope" }, 400);
    }
    return server.observationRefusal(note, error);
  }
}

async function joinScene(
  server: RouteServer,
  request: Request,
  _note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  try {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return jsonResponse({ error: "websocket_upgrade_required" }, 426);
    const url = new URL(request.url);
    const params = new URLSearchParams(url.searchParams);
    // Optional requested interest beyond the camera's space; the server decides what it allows.
    const flag = (key: string) => {
      const value = params.get(key);
      params.delete(key);
      if (value !== null && value !== "true")
        throw new ContractDecodeError(`interest.${key}`, "expected true");
      return value === "true";
    };
    const selection = params.get("selection");
    params.delete("selection");
    const interest = decodeSceneInterest({
      selection,
      conversation: flag("conversation"),
      operator: flag("operator"),
    });
    const scope = decodeBrowserScope(Object.fromEntries(params));
    if (
      Array.from(params.keys()).length !== Object.keys(scope).length ||
      url.searchParams.getAll("selection").length > 1 ||
      url.searchParams.getAll("conversation").length > 1 ||
      url.searchParams.getAll("operator").length > 1
    )
      return jsonResponse({ error: "invalid_scene_scope" }, 400);
    const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((value) => value.trim());
    const carriers = protocols.filter((value) => value.startsWith(SCENE_TICKET_PREFIX));
    const carrier = carriers.length === 1 ? carriers[0] : undefined;
    if (carrier === undefined || carrier === SCENE_TICKET_PREFIX)
      throw new TokenRefusedError("invalid-ticket");
    if (protocols.length !== 2 || !protocols.includes(SCENE_PROTOCOL))
      return jsonResponse({ error: "unsupported_protocol" }, 426);
    const tickets = server.bindings.connectionTickets;
    if (tickets === undefined) return jsonResponse({ error: "scene_unavailable" }, 503);
    const identity = await verifyConnectionTicket(
      tickets.secret,
      carrier.slice(SCENE_TICKET_PREFIX.length),
      scope,
    );
    const identified = await server.authenticator.identifyVerified(request, identity, scope);
    const context = await server.authenticator.authorize(
      identified,
      {
        requestId: crypto.randomUUID(),
        correlationId: decodeOpaqueId(crypto.randomUUID(), "CorrelationId"),
      },
      right.grant,
      right.access,
    );
    if (!context.privacyCeiling.allowedCategories.includes("public_scene"))
      throw new AuthorizationRefusedError("public scene required");
    // Requested interest is authorized here and again on every read; each refusal is stable.
    if (interest.conversation && !context.privacyCeiling.allowedCategories.includes("conversation"))
      return jsonResponse({ error: "conversation_interest_refused" }, 403);
    if (interest.operator)
      try {
        await server.authenticator.authorize(
          identified,
          { requestId: context.requestId, correlationId: context.correlationId },
          INSPECT_GRANT,
          "read",
        );
      } catch (error) {
        if (error instanceof AuthorizationRefusedError)
          return jsonResponse({ error: "operator_interest_refused" }, 403);
        throw error;
      }
    if (server.bindings.sceneConnection === undefined)
      return jsonResponse({ error: "scene_unavailable" }, 503);
    return await server.bindings.sceneConnection(scope, context, interest, identified.principalId);
  } catch (error) {
    if (error instanceof AuthenticationRefusedError)
      return jsonResponse(authenticationRefusalBody(error), authenticationRefusalStatus(error));
    if (error instanceof AuthorizationRefusedError)
      return jsonResponse({ error: "authorization_refused" }, 403);
    if (error instanceof ContractDecodeError)
      return jsonResponse({ error: "invalid_scene_scope" }, 400);
    if (error instanceof RuntimeRouteNotFoundError)
      return jsonResponse({ error: "space_not_found" }, 404);
    if (runtimeFailureClass(error) === "database_unavailable")
      return jsonResponse({ error: "scene_unavailable" }, 503);
    return jsonResponse({ error: "scene_admission_failed" }, 500);
  }
}

/** Navigation decides what the observer sees next and changes no world fact. */
async function changeViewedSpace(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  try {
    const value: unknown = await readBoundedJson(request.clone());
    const change = decodeChangeViewedSpace(value);
    const decide = server.bindings.changeViewedSpace;
    const metadata = readMetadata(request.headers.get("x-correlation-id"));
    note.ids = { ...change.scope, ...metadata };
    const scopeHeaders = new Headers(request.headers);
    scopeHeaders.delete("content-length");
    const authorize = async (scope: BrowserScope) => {
      const identified = await server.authenticator.identify(
        new Request(request.url, {
          method: "POST",
          headers: scopeHeaders,
          body: JSON.stringify(scope),
        }),
      );
      const context = await server.authenticator.authorize(
        identified,
        metadata,
        right.grant,
        right.access,
      );
      if (!context.privacyCeiling.allowedCategories.includes("public_scene"))
        throw new AuthorizationRefusedError("public scene required");
      return context;
    };
    if (decide === undefined) return refusal(note, "inspector_unavailable", 503);
    const answer = await decide(change, authorize);
    // A refused navigation is answered as a disposition, and logged as the refusal it is.
    const refused = answer?.disposition === "permission_denied";
    note.authorization = refused ? "denied" : "authorized";
    note.outcome = refused || answer?.disposition === "unavailable" ? "refused" : "read";
    return answer === null ? new Response(null, { status: 204 }) : jsonResponse(answer);
  } catch (error) {
    return server.observationRefusal(note, error);
  }
}
