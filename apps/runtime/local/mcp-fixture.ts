// The deterministic MCP server of the local world (issue 670). The world's MCP installation operator
// reaches it through its network port, in process: it listens on no port and nothing outside the
// world can reach it, and no other host resolves, so a client's tests install a remote MCP server
// with no network and no outside account. It speaks the pinned 2025-11-25 Streamable HTTP protocol
// as JSON responses and offers one tool, `lookup`, at three endpoints:
//   /anonymous  no credential
//   /static     the bearer token MCP_FIXTURE_TOKEN
//   /oauth      OAuth: protected-resource and authorization-server metadata, a token endpoint that
//               issues MCP_FIXTURE_TOKEN for any code and a revocation endpoint.
import type { McpNetworkPort, McpOAuthClient } from "@clockgrove/application";

/** `.test` is reserved (RFC 2606): no real server can answer at this origin. */
export const MCP_FIXTURE_ORIGIN = "https://mcp.fixture.clockgrove.test";
export const MCP_FIXTURE_ISSUER = `${MCP_FIXTURE_ORIGIN}/issuer`;
/** Deterministic, so a client's tests can use it; it protects nothing. */
export const MCP_FIXTURE_TOKEN = "local-mcp-fixture-token";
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
    const target = new URL(url);
    if (target.origin !== MCP_FIXTURE_ORIGIN) throw new Error("not the fixture server");
    return answer(target.pathname, new Headers(init.headers), String(init.body ?? ""));
  },
};

function answer(path: string, headers: Headers, body: string): Response {
  if (path.startsWith("/.well-known/oauth-protected-resource/"))
    return Response.json({
      resource: `${MCP_FIXTURE_ORIGIN}/${path.slice("/.well-known/oauth-protected-resource/".length)}`,
      authorization_servers: [MCP_FIXTURE_ISSUER],
    });
  if (path === "/.well-known/oauth-authorization-server/issuer")
    return Response.json({
      issuer: MCP_FIXTURE_ISSUER,
      authorization_endpoint: `${MCP_FIXTURE_ORIGIN}/authorize`,
      token_endpoint: `${MCP_FIXTURE_ORIGIN}/token`,
      revocation_endpoint: `${MCP_FIXTURE_ORIGIN}/revoke`,
      code_challenge_methods_supported: ["S256"],
    });
  if (path === "/token")
    return Response.json({
      token_type: "Bearer",
      access_token: MCP_FIXTURE_TOKEN,
      refresh_token: MCP_FIXTURE_TOKEN,
      expires_in: 3600,
    });
  if (path === "/revoke") return new Response(null, { status: 200 });
  if (!["/anonymous", "/static", "/oauth"].includes(path))
    return new Response(null, { status: 404 });
  if (path !== "/anonymous" && headers.get("authorization") !== `Bearer ${MCP_FIXTURE_TOKEN}`)
    return new Response(null, { status: 401 });
  let rpc: { id?: unknown; method?: unknown };
  try {
    rpc = JSON.parse(body);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
  const result =
    rpc.method === "initialize"
      ? {
          protocolVersion: "2025-11-25",
          serverInfo: { name: "clockgrove-local-fixture", version: "1" },
          capabilities: { tools: {} },
        }
      : rpc.method === "tools/list"
        ? {
            tools: [
              {
                name: "lookup",
                description: "Looks a word up in the fixture's dictionary.",
                inputSchema: {
                  type: "object",
                  properties: { query: { type: "string" } },
                  required: ["query"],
                },
              },
            ],
          }
        : rpc.method === "tools/call"
          ? { content: [{ type: "text", text: "fixture" }], isError: false }
          : undefined;
  return Response.json(
    result === undefined
      ? { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }
      : { jsonrpc: "2.0", id: rpc.id, result },
  );
}
