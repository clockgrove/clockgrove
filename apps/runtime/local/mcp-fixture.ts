// The local world (issue 670) shares its deterministic MCP handler with staging. Its operator
// reaches it through its network port, in process: it listens on no port and nothing outside the
// world can reach it, and no other host resolves, so a client's tests install a remote MCP server
// with no network and no outside account. It serves the Streamable HTTP protocol through the MCP SDK
// and offers one tool, `lookup`, which answers "fixture" to every query but `unanswered`, a call it
// receives and never answers (issue 674), at three endpoints:
//   /anonymous  no credential; staging can also report the serving edge for Wave 8
//   /static     the bearer token MCP_FIXTURE_TOKEN
//   /oauth      OAuth: protected-resource and authorization-server metadata, a token endpoint that
//               issues MCP_FIXTURE_TOKEN for any code and a revocation endpoint.
import type { McpNetworkPort, McpOAuthClient } from "@clockgrove/application";
import {
  createMcpHandler,
  fromJsonSchema,
  getOAuthProtectedResourceMetadataUrl,
  McpServer,
  OAuthError,
  OAuthErrorCode,
  type OAuthMetadata,
  type OAuthTokens,
  oauthMetadataResponse,
  requireBearerAuth,
} from "@modelcontextprotocol/server";

/** `.test` is reserved (RFC 2606): no real server can answer at this origin. */
export const MCP_FIXTURE_ORIGIN = "https://mcp.fixture.clockgrove.test";
export const MCP_FIXTURE_ISSUER = `${MCP_FIXTURE_ORIGIN}/issuer`;
/** Deterministic, so a client's tests can use it; it protects nothing. */
export const MCP_FIXTURE_TOKEN = "local-mcp-fixture-token";
/** The `lookup` query the server receives and never answers. */
export const MCP_FIXTURE_UNANSWERED = "unanswered";
/**
 * A public unicast address the operator's address policy admits; never dialled, since the port
 * answers in process. The engine's MCP installation contract test uses the same address.
 */
const FIXTURE_ADDRESS = "93.184.216.34";

/** What the ready line tells a client about the fixture server. */
export function mcpFixtureEndpoints() {
  return {
    anonymous: `${MCP_FIXTURE_ORIGIN}/anonymous`,
    static: { url: `${MCP_FIXTURE_ORIGIN}/static`, token: MCP_FIXTURE_TOKEN },
    oauth: { url: `${MCP_FIXTURE_ORIGIN}/oauth`, issuer: MCP_FIXTURE_ISSUER },
  };
}

/** The registered OAuth client for every installation; only the fixture's issuer matches it. */
export function mcpFixtureOAuthClient(authOrigin: string): (url: string) => McpOAuthClient {
  return (url) => ({
    clientId: "local-fixture",
    issuer: MCP_FIXTURE_ISSUER,
    resource: url,
    redirectUri: `${authOrigin}/mcp/oauth/callback`,
    scopes: ["lookup"],
  });
}

/** The operator's network: the fixture host resolves and is answered in process; nothing else. */
export const mcpFixtureNetwork: McpNetworkPort = {
  resolve: async (hostname) =>
    hostname === new URL(MCP_FIXTURE_ORIGIN).hostname ? [FIXTURE_ADDRESS] : [],
  request: async (url, init) => {
    const request = new Request(url, init);
    if (new URL(request.url).origin !== MCP_FIXTURE_ORIGIN)
      throw new Error("not the fixture server");
    if (await unanswered(request))
      throw new Error("the fixture server received the call and never answered");
    return answer(request);
  },
};

/**
 * Whether the request calls `lookup` with the query `MCP_FIXTURE_UNANSWERED`: the server receives
 * it and never answers, so a write's outcome is uncertain (the approvals scenario's "mark done").
 */
async function unanswered(request: Request): Promise<boolean> {
  if (request.method !== "POST") return false;
  try {
    const message = (await request.clone().json()) as {
      method?: unknown;
      params?: { arguments?: { query?: unknown } };
    };
    return (
      message.method === "tools/call" && message.params?.arguments?.query === MCP_FIXTURE_UNANSWERED
    );
  } catch {
    return false;
  }
}

// The fixture's documents and MCP endpoints are built on @modelcontextprotocol/server, the SDK the
// world's own MCP endpoint uses: its handler speaks the protocol, its middleware serves the OAuth
// metadata and the bearer challenge. Only the token and revocation answers are the fixture's own.
export function fixtureHandler(origin: string, colo?: string) {
  const oauthMetadata: OAuthMetadata = {
    issuer: `${origin}/issuer`,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    revocation_endpoint: `${origin}/revoke`,
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
  };
  const metadataOptions = {
    oauthMetadata,
    resourceServerUrl: new URL(`${origin}/oauth`),
  };
  const tokens: OAuthTokens = {
    token_type: "Bearer",
    access_token: MCP_FIXTURE_TOKEN,
    refresh_token: MCP_FIXTURE_TOKEN,
    expires_in: 3600,
  };
  const verifier = {
    verifyAccessToken: async (token: string) => {
      if (token !== MCP_FIXTURE_TOKEN)
        throw new OAuthError(OAuthErrorCode.InvalidToken, "not the fixture token");
      return { token, clientId: "local-fixture", scopes: [], expiresAt: Date.now() / 1000 + 3600 };
    },
  };
  const bearer = {
    "/static": requireBearerAuth({ verifier }),
    "/oauth": requireBearerAuth({
      verifier,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(metadataOptions.resourceServerUrl),
    }),
  } as const;

  return async function answer(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const metadata = oauthMetadataResponse(request, metadataOptions);
    if (metadata) return metadata;
    // RFC 8414 puts an issuer's path after the well-known segment; the SDK serves only the bare route.
    if (path === "/.well-known/oauth-authorization-server/issuer")
      return Response.json(oauthMetadata);
    if (path === "/token") return Response.json(tokens);
    if (path === "/revoke") return new Response(null, { status: 200 });
    if (path !== "/anonymous" && path !== "/static" && path !== "/oauth")
      return new Response(null, { status: 404 });
    if (path !== "/anonymous") {
      const auth = await bearer[path](request);
      if (auth instanceof Response) return auth;
    }
    return createMcpHandler(() => fixtureServer(path === "/anonymous" ? colo : undefined), {
      legacy: "stateless",
      responseMode: "json",
    }).fetch(request);
  };
}

const answer = fixtureHandler(MCP_FIXTURE_ORIGIN);

function fixtureServer(colo?: string): McpServer {
  const server = new McpServer({ name: "clockgrove-local-fixture", version: "1" });
  server.registerTool(
    "lookup",
    {
      description: "Looks a word up in the fixture's dictionary.",
      inputSchema: fromJsonSchema({
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      }),
    },
    async (args) => {
      const { query } = args as { query: string };
      const text =
        colo && /^[A-Z]{3}$/u.test(colo) && /^edge-location:[a-f0-9-]{36}$/u.test(query)
          ? `${query}:${colo}`
          : "fixture";
      return { content: [{ type: "text", text }] };
    },
  );
  return server;
}
