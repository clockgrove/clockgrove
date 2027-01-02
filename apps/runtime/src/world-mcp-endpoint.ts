import type { VerifiedExternalIdentity, WorldMcpAdmission } from "@clockgrove/application";
import { decodeJwt } from "jose";
import { isGuestHandle } from "./trusted-issuers.js";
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

/** One exchange's verifier: the endpoint and its admission share a single verification. */
function verifyOnce(authentication: WorldMcpAuthentication): WorldMcpAuthentication {
  const verified = new Map<string, Promise<VerifiedExternalIdentity>>();
  return {
    authenticate(token) {
      let result = verified.get(token);
      if (result === undefined) {
        result = authentication.authenticate(token);
        verified.set(token, result);
      }
      return result;
    },
  };
}

/** A verified token's OAuth client (`azp`, else `client_id`), when it names a printable one. */
function tokenClient(token: string): string | undefined {
  if (isGuestHandle(token)) return undefined;
  const claims = decodeJwt(token);
  const client = typeof claims.azp === "string" ? claims.azp : claims.client_id;
  return typeof client === "string" && /^[\x21-\x7e]{1,128}$/u.test(client) ? client : undefined;
}

export interface WorldMcpEndpoint {
  readonly resourceURL: string;
  readonly authentication: WorldMcpAuthentication;
  /** The OpenID Connect issuers the world trusts, published as the resource's authorization servers. */
  readonly authorizationServers: readonly string[];
  /** This exchange's admission, given the endpoint's verifier so the token is verified once. */
  readonly admission: (authentication: WorldMcpAuthentication) => WorldMcpAdmission;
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
  const authentication = verifyOnce(endpoint.authentication);
  // The client identity: the verifying issuer, joined by the token's OAuth client when it names one,
  // so two clients of one person keep distinct channels and command identities.
  let clientId: string | undefined;
  try {
    const issuer = (await authentication.authenticate(credential)).authentication?.issuer;
    const client = issuer === undefined ? undefined : tokenClient(credential);
    clientId = client === undefined ? issuer : `${issuer}#${client}`;
  } catch {
    return challenge();
  }
  if (clientId === undefined) return challenge();
  const response = await handleAdmittedWorldMcpRequest(
    endpoint.application(clientId),
    endpoint.admission(authentication),
    request,
    endpoint.clientOrigins,
  );
  if (response.status === 401) return challenge();
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}
