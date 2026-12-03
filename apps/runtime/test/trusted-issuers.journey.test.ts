// Issue 669: every request and scene connection is authenticated by a token from one of the world's
// trusted issuers. One test per claim, through the runtime's HTTP surface, with tokens signed by the
// built-in test issuer (or a game backend's shared key, or an OIDC issuer served by a local fetch).
import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  decodeOpaqueId,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
} from "@clockgrove/contracts";
import { SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCAL_TEST_PRINCIPALS } from "../local/test-auth.js";
import { createTestIssuer, type TestIssuer } from "../local/test-issuer.js";
import entry from "../src/cloudflare-entry.js";
import { clientOrigins, withCors } from "../src/cors.js";
import { composeTrustedIssuers, oidcIssuer } from "../src/trusted-issuers.js";
import { RuntimeWorker } from "../src/worker.js";
import { handleWorldMcpEndpoint, type WorldMcpEndpoint } from "../src/world-mcp-endpoint.js";
import { authenticationFixture, authenticationRequest } from "./auth-fixture.js";

const identity = decodeOpaqueId("identity-runtime", "ExternalIdentityId");
const principal = LOCAL_TEST_PRINCIPALS.observer.principalId;
const GAME = "https://game.example.test";
const TICKET_SIGNING_KEY = "a-test-connection-ticket-key";
const GAME_KEY = new TextEncoder().encode("a-game-backend-key-of-32-bytes!!");

/** A runtime whose deployment settings trust `issuer` and a game backend's shared key. */
function runtime(issuer: TestIssuer) {
  const links = new Map([
    [JSON.stringify([issuer.issuer, "player"]), identity],
    [JSON.stringify([GAME, "game-player"]), identity],
  ]);
  const provider = composeTrustedIssuers(
    {
      TRUSTED_ISSUERS: JSON.stringify([
        issuer.setting,
        { kind: "shared-key", issuer: GAME, audience: issuer.audience },
      ]),
      TRUSTED_ISSUER_KEYS: JSON.stringify({ [GAME]: Buffer.from(GAME_KEY).toString("base64url") }),
      PROVIDER_ENVIRONMENT: "ci",
    },
    async (iss, subject) => links.get(JSON.stringify([iss, subject])),
  );
  // An observer of the world: it may watch the scene stream.
  const fixture = authenticationFixture(
    {
      provider,
      mapping: {
        resolvePrincipal: async (id) =>
          id.externalIdentityId === identity ? principal : undefined,
      },
    },
    "observer",
  );
  fixture.setWorldGrants(
    ["runtime:no-op", "runtime:world-observe"].map((grant) => decodeOpaqueId(grant, "GrantRef")),
  );
  const sceneConnection = vi.fn(async () => new Response(null, { status: 204 }));
  const getSpace = vi.fn(() => {
    throw new Error("must not route");
  });
  const worker = new RuntimeWorker(fixture.authenticator, {
    getSpace,
    sceneConnection,
    connectionTickets: { secret: TICKET_SIGNING_KEY },
  });
  return { fixture, worker, sceneConnection };
}

const SCOPE = {
  tenantId: "tenant-runtime",
  worldId: "world-runtime",
  timelineId: "timeline-runtime",
  spaceId: "space-runtime",
};

/** The token exchanged for a connection ticket as a native client sends it: no Origin header. */
function exchange(worker: RuntimeWorker, token: string): Promise<Response> {
  return worker.fetch(
    new Request(`http://runtime.test${CONNECTION_TICKET_ROUTE}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(SCOPE),
    }),
  );
}

/** A scene stream join with `carrier` next to the scene protocol. */
async function sceneJoin(worker: RuntimeWorker, carrier: string, spaceId = SCOPE.spaceId) {
  const url = new URL("http://runtime.test/v1/projection");
  for (const [key, value] of Object.entries({ ...SCOPE, spaceId }))
    url.searchParams.set(key, value);
  const response = await worker.fetch(
    new Request(url, {
      headers: { upgrade: "websocket", "sec-websocket-protocol": `${SCENE_PROTOCOL}, ${carrier}` },
    }),
  );
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}

async function ticketCarrier(worker: RuntimeWorker, token: string): Promise<string> {
  const response = await exchange(worker, token);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return `${SCENE_TICKET_PREFIX}${decodeConnectionTicket(await response.json()).ticket}`;
}

const refusedTicket = (reason: string) => ({
  status: 401,
  body: { error: "authentication_refused", reason },
});

async function refusal(worker: RuntimeWorker, token: string) {
  const response = await worker.fetch(authenticationRequest({}, token));
  return { status: response.status, body: await response.json() };
}

describe("trusted issuers", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("a valid token from a trusted issuer connects a native client with no Origin to the scene stream and authenticates requests", async () => {
    const issuer = await createTestIssuer();
    const { fixture, worker, sceneConnection } = runtime(issuer);
    const token = await issuer.mint("player");
    expect(await sceneJoin(worker, await ticketCarrier(worker, token))).toEqual({
      status: 204,
      body: null,
    });
    expect(sceneConnection).toHaveBeenCalledOnce();
    const context = await fixture.authenticator.authenticate(authenticationRequest({}, token));
    expect(context.principalId).toBe(principal);
    expect(context.externalIdentityId).toBe("identity-runtime");
  });

  it("a configured browser origin may read answers through CORS; another origin only sends", async () => {
    const GAME_PAGE = "https://play.game.example";
    const preflight = await entry.fetch(
      new Request(`http://runtime.test${CONNECTION_TICKET_ROUTE}`, {
        method: "OPTIONS",
        headers: { origin: GAME_PAGE, "access-control-request-method": "POST" },
      }),
      { CLIENT_ORIGINS: JSON.stringify([GAME_PAGE]) } as never,
    );
    expect([preflight.status, Object.fromEntries(preflight.headers)]).toEqual([
      204,
      {
        "access-control-allow-headers":
          "authorization, content-type, x-correlation-id, mcp-protocol-version, mcp-session-id, last-event-id",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-origin": GAME_PAGE,
        "access-control-max-age": "600",
        "cache-control": "no-store",
        vary: "Origin",
      },
    ]);
    const issuer = await createTestIssuer();
    const { worker } = runtime(issuer);
    const token = await issuer.mint("player");
    const answer = async (origin: string) => {
      const request = new Request(`http://runtime.test${CONNECTION_TICKET_ROUTE}`, {
        method: "POST",
        headers: { origin, authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(SCOPE),
      });
      const response = await withCors(request, clientOrigins(JSON.stringify([GAME_PAGE])), () =>
        worker.fetch(request),
      );
      return [response.status, response.headers.get("access-control-allow-origin")];
    };
    expect(await answer(GAME_PAGE)).toEqual([200, GAME_PAGE]);
    expect(await answer("https://elsewhere.example")).toEqual([200, null]);
  });

  it("a malformed client origin list trusts no origin at all", async () => {
    const GAME_PAGE = "https://play.game.example";
    for (const setting of [
      JSON.stringify([`${GAME_PAGE}/`, 1]),
      JSON.stringify([GAME_PAGE, 1]),
      JSON.stringify(GAME_PAGE),
      GAME_PAGE,
    ]) {
      const preflight = await entry.fetch(
        new Request(`http://runtime.test${CONNECTION_TICKET_ROUTE}`, {
          method: "OPTIONS",
          headers: { origin: GAME_PAGE, "access-control-request-method": "POST" },
        }),
        { CLIENT_ORIGINS: setting } as never,
      );
      expect([
        setting,
        preflight.status,
        preflight.headers.get("access-control-allow-origin"),
      ]).toEqual([setting, 204, null]);
    }
  });

  it("the world MCP endpoint admits a configured browser origin only on the MCP resource, never on its cookie-reading OAuth routes", async () => {
    const GAME_PAGE = "https://play.game.example";
    const handled = vi.fn(async () => new Response(null, { status: 204 }));
    const endpoint = {
      resourceURL: "https://runtime.test/mcp",
      authentication: {
        handle: handled,
        authenticate: async () => {
          throw new Error("refused");
        },
      },
      clientOrigins: new Set([GAME_PAGE]),
    } as unknown as WorldMcpEndpoint;
    const status = async (path: string, origin: string) =>
      (
        await handleWorldMcpEndpoint(
          new Request(`https://runtime.test${path}`, { method: "POST", headers: { origin } }),
          endpoint,
        )
      ).status;
    // On `/mcp` the configured origin reaches the bearer check (401 without a token).
    expect(await status("/mcp", GAME_PAGE)).toBe(401);
    expect(await status("/mcp", "https://elsewhere.example")).toBe(403);
    for (const path of ["/api/auth/oauth2/token", "/api/auth/api-key/create"]) {
      expect([path, await status(path, GAME_PAGE)]).toEqual([path, 403]);
      expect([path, await status(path, "https://runtime.test")]).toEqual([path, 204]);
    }
    expect(handled).toHaveBeenCalledTimes(2);
  });

  it("a game backend's shared-key token is accepted", async () => {
    const issuer = await createTestIssuer();
    const { fixture } = runtime(issuer);
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(GAME)
      .setAudience(issuer.audience)
      .setSubject("game-player")
      .setIssuedAt()
      .setExpirationTime("2m")
      .sign(GAME_KEY);
    const context = await fixture.authenticator.authenticate(authenticationRequest({}, token));
    expect(context.principalId).toBe(principal);
  });

  it("refuses an expired token", async () => {
    const issuer = await createTestIssuer();
    const { worker } = runtime(issuer);
    const issuedAt = Math.floor(Date.now() / 1000) - 600;
    const token = await issuer.mint("player", { issuedAt, expiresIn: 300 });
    expect(await refusal(worker, token)).toEqual({
      status: 401,
      body: { error: "authentication_refused", reason: "token-expired" },
    });
    const exchanged = await exchange(worker, token);
    expect({ status: exchanged.status, body: await exchanged.json() }).toEqual(
      refusedTicket("token-expired"),
    );
  });

  it("a connection ticket opens only its own scope's stream, only before it expires", async () => {
    const issuer = await createTestIssuer();
    const { worker, sceneConnection } = runtime(issuer);
    const token = await issuer.mint("player");
    const carrier = await ticketCarrier(worker, token);
    expect(await sceneJoin(worker, carrier, "space-elsewhere")).toEqual(
      refusedTicket("invalid-ticket"),
    );
    // The token itself, in the bearer carrier the stream once took, opens nothing.
    expect(await sceneJoin(worker, `clockgrove.bearer.${token}`)).toEqual(
      refusedTicket("invalid-ticket"),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31_000);
    expect(await sceneJoin(worker, carrier)).toEqual(refusedTicket("ticket-expired"));
    expect(sceneConnection).not.toHaveBeenCalled();
  });

  it("refuses a token for another audience", async () => {
    const issuer = await createTestIssuer();
    const { worker } = runtime(issuer);
    const token = await issuer.mint("player", { audience: "another-world" });
    expect(await refusal(worker, token)).toEqual({
      status: 401,
      body: { error: "authentication_refused", reason: "wrong-audience" },
    });
  });

  it("refuses an unsigned token", async () => {
    const issuer = await createTestIssuer();
    const { worker } = runtime(issuer);
    expect(await refusal(worker, issuer.mintUnsigned("player"))).toEqual({
      status: 401,
      body: { error: "authentication_refused", reason: "unsigned-token" },
    });
  });

  it("refuses a token from an issuer the world does not trust", async () => {
    const issuer = await createTestIssuer();
    const { worker } = runtime(issuer);
    const stranger = await createTestIssuer("https://stranger.example.test");
    expect(await refusal(worker, await stranger.mint("player"))).toEqual({
      status: 401,
      body: { error: "authentication_refused", reason: "unknown-issuer" },
    });
    // Same issuer name, a key the issuer never published: the signature check refuses it.
    const impostor = await createTestIssuer();
    expect(await refusal(worker, await impostor.mint("player"))).toEqual({
      status: 401,
      body: { error: "authentication_refused", reason: "invalid-signature" },
    });
  });

  /** An OIDC issuer served by a local fetch, composed as the runtime composes it per request. */
  function oidcWorld(IDP: string, serve: (url: string) => Response | Promise<Response>) {
    const fetches: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      fetches.push(url);
      return serve(url);
    }) as unknown as typeof globalThis.fetch;
    const env = {
      TRUSTED_ISSUERS: JSON.stringify([{ kind: "oidc", issuer: IDP, audience: "world" }]),
      PROVIDER_ENVIRONMENT: "production",
    };
    // Each request composes its provider afresh, as `composeRuntime` does.
    const request = () =>
      composeTrustedIssuers(
        env,
        async (iss, subject) => (iss === IDP && subject === "player" ? identity : undefined),
        { fetch },
      );
    return { fetches, request };
  }

  it("an OIDC issuer is checked through its published keys and key rotation is followed", async () => {
    const IDP = "https://idp.example.test";
    const before = await createTestIssuer(IDP, "world");
    const after = await createTestIssuer(IDP, "world");
    let published = before.setting.jwks;
    const { fetches, request } = oidcWorld(IDP, (url) => {
      if (url === `${IDP}/.well-known/openid-configuration`)
        return Response.json({ issuer: IDP, jwks_uri: `${IDP}/keys` });
      if (url === `${IDP}/keys`) return Response.json(published);
      return new Response(null, { status: 404 });
    });
    const token = await before.mint("player");
    // Three requests with one token: discovery and keys are fetched once per isolate, not per request.
    for (let i = 0; i < 3; i += 1)
      expect((await request().authenticate(token)).externalIdentityId).toBe(identity);
    // A forged token naming the issuer and a known key fetches nothing more.
    const [header, payload] = token.split(".");
    await expect(request().authenticate(`${header}.${payload}.AAAA`)).rejects.toMatchObject({
      reason: "invalid-signature",
    });
    expect(fetches).toEqual([`${IDP}/.well-known/openid-configuration`, `${IDP}/keys`]);
    // The issuer rotates its signing key; a token under the new key makes the runtime refetch.
    published = after.setting.jwks;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31_000);
    expect((await request().authenticate(await after.mint("player"))).externalIdentityId).toBe(
      identity,
    );
    expect(fetches).toEqual([
      `${IDP}/.well-known/openid-configuration`,
      `${IDP}/keys`,
      `${IDP}/keys`,
    ]);
  });

  it("an issuer whose key set is down refuses as issuer-unavailable, not as a bad token", async () => {
    const IDP = "https://idp-down.example.test";
    const issuer = await createTestIssuer(IDP, "world");
    const { request } = oidcWorld(IDP, (url) =>
      url === `${IDP}/.well-known/openid-configuration`
        ? Response.json({ issuer: IDP, jwks_uri: `${IDP}/keys` })
        : new Response("unavailable", { status: 503 }),
    );
    await expect(request().authenticate(await issuer.mint("player"))).rejects.toMatchObject({
      reason: "issuer-unavailable",
    });
  });

  it("a discovery that hangs is aborted after 5 s and refused as issuer-unavailable", async () => {
    const IDP = "https://idp-hung.example.test";
    const issuer = await createTestIssuer(IDP, "world");
    // The deadline the fetch is given, held here so the test fires it instead of waiting 5 s.
    const deadlines: number[] = [];
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      deadlines.push(ms);
      return deadline.signal;
    });
    let fetched!: () => void;
    const started = new Promise<void>((resolve) => (fetched = resolve));
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      fetched();
      // A server that never answers: only the fetch's own signal ends the wait.
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      );
    }) as typeof globalThis.fetch;
    const verified = oidcIssuer({ issuer: IDP, audience: "world" }, { fetch }).verify(
      await issuer.mint("player"),
    );
    await started;
    expect(deadlines).toEqual([5_000]);
    deadline.abort(new DOMException("timed out", "TimeoutError"));
    await expect(verified).rejects.toMatchObject({ reason: "issuer-unavailable" });
  });

  it("discovery is bounded in size and retried at most once per cooldown", async () => {
    const IDP = "https://idp-slow.example.test";
    const issuer = await createTestIssuer(IDP, "world");
    const token = await issuer.mint("player");
    const signals: (AbortSignal | undefined)[] = [];
    let serve: () => Response = () => new Response("x".repeat(65 * 1024), { status: 200 });
    const fetches: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      fetches.push(String(input));
      signals.push(init?.signal ?? undefined);
      return serve();
    }) as unknown as typeof globalThis.fetch;
    let clock = 1_000_000_000_000;
    const port = oidcIssuer({ issuer: IDP, audience: "world" }, { fetch, now: () => clock });
    // An oversized discovery document is refused unread past the bound.
    await expect(port.verify(token)).rejects.toMatchObject({ reason: "issuer-unavailable" });
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    // Within the cooldown, tokens naming the issuer cause no further discovery.
    clock += 29_000;
    await expect(port.verify(token)).rejects.toMatchObject({ reason: "issuer-unavailable" });
    expect(fetches).toHaveLength(1);
    // After it, discovery is retried.
    clock += 2_000;
    serve = () => new Response(null, { status: 503 });
    await expect(port.verify(token)).rejects.toMatchObject({ reason: "issuer-unavailable" });
    expect(fetches).toHaveLength(2);
  });
});
