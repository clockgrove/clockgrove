import type { VerifiedExternalIdentity, WorldMcpAdmission } from "@clockgrove/application";
import { handleAdmittedWorldMcpRequest } from "./world-mcp-admission.js";
import type { WorldMcpApplication } from "./world-mcp-commands.js";

const RESOURCE_METADATA = "/.well-known/oauth-protected-resource/mcp";

export function isWorldMcpRoute(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname === RESOURCE_METADATA ||
    pathname === "/.well-known/oauth-protected-resource"
  );
}

/** Verifies a bearer token: the runtime's trusted-issuer provider. */
export interface WorldMcpAuthentication {
  authenticate(token: string): Promise<VerifiedExternalIdentity>;
}

export interface WorldMcpEndpoint {
  readonly resourceURL: string;
  readonly authentication: WorldMcpAuthentication;
  /** The OpenID Connect issuers the world trusts, published as the resource's authorization servers. */
  readonly authorizationServers: readonly string[];
  readonly admission: WorldMcpAdmission;
  /** A new application facade for this exchange; client identity comes only from verification. */
  readonly application: (clientId: string) => WorldMcpApplication;
  /** The browser origins the deployment names (`CLIENT_ORIGINS`), admitted besides its own. */
  readonly clientOrigins?: ReadonlySet<string>;
}

/** Public, stateless composition over ordinary application use cases and live credentials. */
export async function handleWorldMcpEndpoint(
  request: Request,
  endpoint: WorldMcpEndpoint,
): Promise<Response> {
  const url = new URL(request.url);
  const resource = new URL(endpoint.resourceURL);
  const metadataURL = new URL(RESOURCE_METADATA, resource.origin).toString();
  const challenge = () =>
    Response.json(
      { error: "authentication_refused" },
      {
        status: 401,
        headers: {
          "www-authenticate": `Bearer resource_metadata="${metadataURL}"`,
          "cache-control": "no-store",
        },
      },
    );
  if (url.origin !== resource.origin || !isWorldMcpRoute(url.pathname))
    return Response.json({ error: "not_found" }, { status: 404 });
  // MCP's HTTP transport requires an Origin check against DNS rebinding: a browser page is admitted
  // only from the resource's own origin or a configured client origin; a native client sends none.
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== resource.origin && !endpoint.clientOrigins?.has(origin))
    return Response.json({ error: "origin_refused" }, { status: 403 });
  if (url.pathname !== resource.pathname) {
    if (request.method !== "GET") return new Response(null, { status: 405 });
    return Response.json({
      resource: endpoint.resourceURL,
      authorization_servers: endpoint.authorizationServers,
      bearer_methods_supported: ["header"],
      resource_name: "Clockgrove world MCP",
    });
  }
  const credential = /^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
  if (credential === undefined) return challenge();
  let clientId: string | undefined;
  try {
    clientId = (await endpoint.authentication.authenticate(credential)).authentication?.issuer;
  } catch {
    return challenge();
  }
  if (clientId === undefined) return challenge();
  const response = await handleAdmittedWorldMcpRequest(
    endpoint.application(clientId),
    endpoint.admission,
    request,
  );
  if (response.status === 401) return challenge();
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}
