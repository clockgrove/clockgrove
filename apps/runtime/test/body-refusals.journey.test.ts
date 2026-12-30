// test-tier: 1
// test-reason: Runtime Worker and MCP servers handle authenticated HTTP requests.
// test-seconds: 0.2
// test-claim: Both MCP doors, private start, acts, reads, talk and guest join distinguish size from malformed input.
import { WorldMcpAdmission } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { createTestIssuer } from "../local/test-issuer.js";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";
import { openGuestIssuer } from "../src/guest-shared.js";
import { composeTrustedIssuers } from "../src/trusted-issuers.js";
import { RuntimeWorker } from "../src/worker.js";
import { handleWorldMcpEndpoint } from "../src/world-mcp-endpoint.js";
import { authenticationFixture } from "./auth-fixture.js";

it("distinguishes oversized bodies from malformed JSON and UTF-8 before play", async () => {
  const issuer = await createTestIssuer();
  const provider = composeTrustedIssuers(
    { TRUSTED_ISSUERS: JSON.stringify([issuer.setting]), PROVIDER_ENVIRONMENT: "ci" },
    async () => decodeOpaqueId("identity-runtime", "ExternalIdentityId"),
  );
  const mapping = {
    resolvePrincipal: async () => decodeOpaqueId("principal-runtime", "PrincipalId"),
  };
  const { authenticator } = authenticationFixture({ provider, mapping });
  const unexpected = (): never => {
    throw new Error("refused input reached the world");
  };
  const worker = new RuntimeWorker(authenticator, { getSpace: unexpected });
  const origin = "https://town.test";
  const authorization = `Bearer ${await issuer.mint("player")}`;
  const post = (path: string, body: string | Uint8Array<ArrayBuffer>, guest = false) =>
    new Request(origin + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(guest ? {} : { authorization }) },
      body,
    });
  const malformed = new Uint8Array([0xff]);
  const oversized = (max: number) => " ".repeat(max) + "{";
  const games = openGuestIssuer({
    guest: { issuer: "https://guest.test", audience: origin },
    issuers: [],
    keys: {},
    environment: "ci",
    scope: { tenantId: "town", worldId: "world", timelineId: "live" },
    spaces: ["here"],
    policy: { sharedGuests: true },
    ledger: {
      key: Buffer.alloc(32).toString("base64url"),
      guestAction: unexpected,
      retireActions: unexpected,
      homes: unexpected,
      ended: unexpected,
      end: unexpected,
    },
  }).bind();
  for (const [path, max, invalid] of [
    ["/v1/private-games/guest", 8192, "invalid-body"],
    ["/v1/runtime/private-worlds/start", 4096, "invalid_world_command"],
    ["/v1/runtime/commands", 131072, "invalid_world_command"],
    ["/v1/runtime/guests/join", 2048, "invalid_guest_join_request"],
    ["/v1/runtime/visitors/look", 131072, "invalid_world_command"],
    ["/v1/runtime/guests/talk", 131072, "invalid_inspection_request"],
    ["/v1/runtime/world-directory", 131072, "invalid_inspection_request"],
  ] as const) {
    const mint = path === "/v1/private-games/guest";
    for (const [body, status, error] of [
      [malformed, 400, invalid],
      ["{".padEnd(max), 400, invalid],
      [oversized(max), 413, mint ? "request-too-large" : "request_too_large"],
    ] as const) {
      const response = await (mint ? games : worker).fetch(post(path, body, mint));
      expect([response.status, await response.json()], path).toEqual([status, { error }]);
    }
  }
  for (const guest of [true, false]) {
    for (const [body, status, code, message] of [
      [oversized(131072), 413, -32013, "request_too_large"],
      [malformed, 400, -32600, "invalid_request_body"],
      ["{", 400, -32600, "mcp_request_refused"],
    ] as const) {
      const request = post("/mcp", body, guest);
      const response = guest
        ? await handleGuestMcpRequest(request, { ownOrigin: origin, games: unexpected })
        : await handleWorldMcpEndpoint(request, {
            resourceURL: request.url,
            authentication: provider,
            authorizationServers: [],
            admission: (verified) =>
              new WorldMcpAdmission({
                provider: verified,
                mapping,
                store: { reserve: async () => true },
              }),
            application: () => ({ fetch: async () => Response.json({ version: 1, entries: [] }) }),
          });
      if (response instanceof Request) throw new Error("guest request fell through");
      expect([response.status, await response.json()]).toEqual([
        status,
        { jsonrpc: "2.0", id: null, error: { code, message } },
      ]);
    }
  }
});
