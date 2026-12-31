import {
  AuthenticationRefusedError,
  AuthorizationRefusedError,
  PreviewCredentialDenied,
  safeMcpNetworkRefusal,
} from "@clockgrove/application";
import { MCP_INSTALL_GRANT, MCP_ROUTES, type McpRuntimeAction } from "../../mcp.js";
import {
  authenticationRefusalBody,
  authenticationRefusalStatus,
} from "../../trusted-composition.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import { BodyTooLargeError, jsonResponse, readBoundedJson } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    mcp: true;
  }
}

/** The operator's MCP installations. */
export const mcpRoutes: RouteGroup<"mcp"> = {
  id: "mcp",
  routes: MCP_ROUTES.map((action) =>
    route({
      path: `/v1/runtime/mcp/${action}`,
      logs: null,
      right: { grant: MCP_INSTALL_GRANT },
      handle: (server, request, _note, right) => installation(server, request, right, action),
    }),
  ),
};

async function installation(
  server: RouteServer,
  request: Request,
  right: GrantRight,
  action: McpRuntimeAction,
): Promise<Response> {
  try {
    const identified = await server.authenticator.identify(request.clone());
    const context = await server.authenticator.authorize(identified, undefined, right.grant);
    if (!server.bindings.mcp) return jsonResponse({ error: "mcp_unavailable" }, 503);
    const input: unknown = await readBoundedJson(request);
    if (!input || typeof input !== "object" || Array.isArray(input))
      return jsonResponse({ error: "invalid_mcp_request" }, 400);
    return jsonResponse(
      await server.bindings.mcp.execute(action, input as Record<string, unknown>, context),
      200,
      action === "list"
        ? {
            "X-Clockgrove-MCP-Strictly-Public": String(
              server.bindings.mcpStrictlyPublic?.() === true,
            ),
          }
        : {},
    );
  } catch (error) {
    if (error instanceof AuthenticationRefusedError)
      return jsonResponse(authenticationRefusalBody(error), authenticationRefusalStatus(error));
    if (error instanceof AuthorizationRefusedError)
      return jsonResponse({ error: "authorization_refused" }, 403);
    if (error instanceof BodyTooLargeError)
      return jsonResponse({ error: "request_too_large" }, 413);
    if (error instanceof SyntaxError) return jsonResponse({ error: "invalid_mcp_request" }, 400);
    // Closed refusal codes only; no request body, provider text or exception enters logs.
    if (error instanceof PreviewCredentialDenied) return jsonResponse({ error: error.code }, 403);
    const refusal = safeMcpNetworkRefusal(error);
    return jsonResponse({ error: refusal?.code ?? "mcp_operation_failed" }, refusal ? 400 : 503);
  }
}
