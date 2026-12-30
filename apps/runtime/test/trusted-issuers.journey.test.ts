// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 0.2
// test-claim: Only a trusted issuer's valid token connects a client, and a bad origin list trusts
//   no origin

// Issue 669: every request and scene connection is authenticated by a token from one of the world's
// trusted issuers. One test per claim, through the runtime's HTTP surface, with tokens signed by the
// built-in test issuer (or a game backend's shared key, or an OIDC issuer served by a local fetch).
import {
  AuthorizationRefusedError,
  type PrincipalMappingPort,
  WorldMcpAdmission,
} from "@clockgrove/application";
import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  decodeOpaqueId,
  IDENTITY_LINK_ROUTE,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
} from "@clockgrove/contracts";
import { SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCAL_TEST_PRINCIPALS } from "../local/test-auth.js";
import { createTestIssuer, type TestIssuer } from "../local/test-issuer.js";
import entry, {
  injectRuntimeComposition,
  type RuntimeCompositionFunction,
} from "../src/cloudflare-entry.js";
import { clientOrigins, withCors } from "../src/cors.js";
import { guestIssuerPort } from "../src/guest-shared.js";
import {
  composeTrustedIssuers,
  oidcIssuer,
  oidcIssuers,
  refusingAuthenticationProvider,
  type TrustedIssuerPort,
} from "../src/trusted-issuers.js";
import { type RuntimeOwnerBindings, RuntimeWorker } from "../src/worker.js";
import { WorldOwnerUnavailableError } from "../src/world-commands.js";
import { handleWorldMcpEndpoint, type WorldMcpEndpoint } from "../src/world-mcp-endpoint.js";
import { authenticationFixture, authenticationRequest } from "./auth-fixture.js";

const identity = decodeOpaqueId("identity-runtime", "ExternalIdentityId");
const principal = LOCAL_TEST_PRINCIPALS.observer.principalId;
const GAME = "https://game.example.test";
const TICKET_SIGNING_KEY = "a-test-connection-ticket-key";
const GAME_KEY = new TextEncoder().encode("a-game-backend-key-of-32-bytes!!");

/**
 * A runtime whose deployment settings trust `issuer`, mapping its `age_verified` claim to the
 * `ageVerified` fact unless `claims` says otherwise, a game backend's shared key, and `service`, a
 * service issuer whose `backend` subject is linked to the same identity.
 */
function runtime(
  issuer: TestIssuer,
  {
    claims = { ageVerified: "age_verified", role: "role" },
    safetyRules,
    service,
    guest,
  }: {
    claims?: Record<string, string>;
    safetyRules?: RuntimeOwnerBindings["safetyRules"];
    service?: TestIssuer;
    guest?: TrustedIssuerPort;
  } = {},
) {
  const links = new Map([
    [JSON.stringify([issuer.issuer, "player"]), identity],
    [JSON.stringify([GAME, "game-player"]), identity],
    [JSON.stringify([service?.issuer, "backend"]), identity],
  ]);
  const linkers = new Map<string, { issuer: string; subject: string }>();
  const provider = composeTrustedIssuers(
    {
      TRUSTED_ISSUERS: JSON.stringify([
        { ...issuer.setting, claims },
        { kind: "shared-key", issuer: GAME, audience: issuer.audience },
        ...(service === undefined ? [] : [{ ...service.setting, callerKind: "service" }]),
      ]),
      TRUSTED_ISSUER_KEYS: JSON.stringify({ [GAME]: Buffer.from(GAME_KEY).toString("base64url") }),
      PROVIDER_ENVIRONMENT: "ci",
    },
    async (iss, subject) => links.get(JSON.stringify([iss, subject])),
    { guest },
  );
  const mapping: PrincipalMappingPort = {
    resolvePrincipal: async (id) => (id.externalIdentityId === identity ? principal : undefined),
  };
  // An observer of the world: it may watch the scene stream.
  const fixture = authenticationFixture({ provider, mapping }, "observer");
  fixture.setWorldGrants(
    ["runtime:no-op", "runtime:world-observe"].map((grant) => decodeOpaqueId(grant, "GrantRef")),
  );
  const sceneConnection = vi.fn(async () => new Response(null, { status: 204 }));
  const getSpace = vi.fn<RuntimeOwnerBindings["getSpace"]>(() => {
    throw new Error("must not route");
  });
  const worker = new RuntimeWorker(fixture.authenticator, {
    getSpace,
    sceneConnection,
    connectionTickets: { secret: TICKET_SIGNING_KEY },
    // Management's links; the mapping knows one identity, so every link names it.
    identityLinking: {
      linkIdentity: async (iss, subject, _principal, linkedBy) => {
        const key = JSON.stringify([iss, subject]);
        if (links.has(key)) return "taken";
        links.set(key, identity);
        linkers.set(key, linkedBy);
        return "linked";
      },
    },
    ...(safetyRules === undefined ? {} : { safetyRules }),
  });
  return { fixture, worker, sceneConnection, provider, mapping, getSpace, linkers };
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
      new Request(`https://runtime.test${CONNECTION_TICKET_ROUTE}`, {
        method: "OPTIONS",
        headers: { origin: GAME_PAGE, "access-control-request-method": "POST" },
      }),
      { CLIENT_ORIGINS: JSON.stringify([GAME_PAGE]) } as never,
    );
    expect([preflight.status, Object.fromEntries(preflight.headers)]).toEqual([
      204,
      {
        "access-control-allow-headers":
          "authorization, content-type, x-correlation-id, traceparent, mcp-protocol-version, mcp-session-id, last-event-id, x-clockgrove-personal-details",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-origin": GAME_PAGE,
        "access-control-max-age": "600",
        "cache-control": "no-store",
        vary: "Origin",
        traceresponse: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/u),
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
        new Request(`https://runtime.test${CONNECTION_TICKET_ROUTE}`, {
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

  it("the world MCP server takes a trusted issuer's token, challenges any other and publishes its OIDC issuers", async () => {
    const GAME_PAGE = "https://play.game.example";
    const IDP = "https://idp.example.test";
    const issuer = await createTestIssuer();
    const { provider, mapping } = runtime(issuer);
    const clients: string[] = [];
    let verifications = 0;
    const endpoint: WorldMcpEndpoint = {
      resourceURL: "https://runtime.test/mcp",
      authentication: {
        authenticate: (token) => {
          verifications += 1;
          return provider.authenticate(token);
        },
      },
      authorizationServers: oidcIssuers({
        TRUSTED_ISSUERS: JSON.stringify([
          issuer.setting,
          { kind: "oidc", issuer: IDP, audience: "world" },
        ]),
        PROVIDER_ENVIRONMENT: "ci",
      }),
      admission: (verified) =>
        new WorldMcpAdmission({
          provider: verified,
          mapping,
          store: { reserve: async () => true },
        }),
      application: (clientId) => {
        clients.push(clientId);
        // The world directory the server reads to confirm the caller; the runtime's own is PostgreSQL.
        return { fetch: async () => Response.json({ version: 1, entries: [] }) };
      },
      clientOrigins: new Set([GAME_PAGE]),
    };
    // As a native client sends it: no Origin.
    const mcp = async (token: string, origin?: string) => {
      const response = await handleWorldMcpEndpoint(
        new Request("https://runtime.test/mcp", {
          method: "POST",
          headers: {
            ...(origin === undefined ? {} : { origin }),
            authorization: `Bearer ${token}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-protocol-version": "2025-11-25",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
        endpoint,
      );
      return [response.status, response.headers.get("www-authenticate")];
    };
    expect(await mcp(await issuer.mint("player"))).toEqual([200, null]);
    expect(await mcp(await issuer.mint("player"), GAME_PAGE)).toEqual([200, null]);
    expect(await mcp(await issuer.mint("player"), "https://runtime.test")).toEqual([200, null]);
    // One verification per exchange: the admission reuses the endpoint's.
    expect(verifications).toBe(3);
    // A token naming its OAuth client keeps that client distinct within the issuer.
    expect(await mcp(await issuer.mint("player", { claims: { azp: "console" } }))).toEqual([
      200,
      null,
    ]);
    expect(await mcp(await issuer.mint("player", { claims: { client_id: "agent" } }))).toEqual([
      200,
      null,
    ]);
    expect(clients).toEqual([
      issuer.issuer,
      issuer.issuer,
      issuer.issuer,
      `${issuer.issuer}#console`,
      `${issuer.issuer}#agent`,
    ]);
    const stranger = await createTestIssuer("https://stranger.example.test");
    const challenge =
      'Bearer resource_metadata="https://runtime.test/.well-known/oauth-protected-resource/mcp"';
    expect(await mcp(await stranger.mint("player"))).toEqual([401, challenge]);
    expect(await mcp(await issuer.mint("player"), "https://elsewhere.example")).toEqual([
      403,
      null,
    ]);
    const metadata = await handleWorldMcpEndpoint(
      new Request("https://runtime.test/.well-known/oauth-protected-resource/mcp", {
        headers: { origin: GAME_PAGE },
      }),
      endpoint,
    );
    expect([metadata.status, await metadata.json()]).toEqual([
      200,
      {
        resource: "https://runtime.test/mcp",
        authorization_servers: [IDP],
        bearer_methods_supported: ["header"],
        resource_name: "Clockgrove world MCP",
      },
    ]);
    // The engine signs no one in: no authorization server or sign-in routes of its own.
    for (const path of ["/api/auth/ok", "/.well-known/oauth-authorization-server"]) {
      const response = await entry.fetch(new Request(`https://runtime.test${path}`), {} as never);
      expect([path, response.status]).toEqual([path, 404]);
    }
  });

  it("free text needs the claim its safety rule names, read through the issuer's claim mapping", async () => {
    const issuer = await createTestIssuer();
    const { fixture, worker } = runtime(issuer, { safetyRules: ["adults-only-free-text-chat"] });
    fixture.setPrivacyCeiling({ version: 1, allowedCategories: ["public_scene", "conversation"] });
    const send = async (path: string, token: string, fields: object = {}, target = worker) => {
      const response = await target.fetch(
        new Request(`http://runtime.test${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ version: 1, ...SCOPE, ...fields }),
        }),
      );
      return [response.status, await response.json()];
    };
    const say = { actorId: "fixture.keeper", messageId: "say-1", text: "Hello, Keeper." };
    const adult = await issuer.mint("player", { claims: { age_verified: true } });
    expect(
      (await fixture.authenticator.authenticate(authenticationRequest({}, adult))).facts,
    ).toEqual({ ageVerified: true });
    // Past the gate: this fixture binds no conversation store and no scene to address.
    expect(await send("/v1/runtime/conversations/list", adult)).toEqual([
      503,
      { error: "conversation_unavailable" },
    ]);
    expect(await send("/v1/runtime/say", adult, say)).toEqual([
      503,
      { error: "inspector_unavailable" },
    ]);
    const missing = {
      error: "safety_claim_missing",
      rule: "adults-only-free-text-chat",
      claim: "ageVerified",
    };
    const talk = { sessionId: "session-1", messageId: "talk-1", text: "Hello again." };
    for (const token of [
      await issuer.mint("player"),
      await issuer.mint("player", { claims: { age_verified: "yes" } }),
    ]) {
      expect(await send("/v1/runtime/say", token, say)).toEqual([403, missing]);
      expect(await send("/v1/runtime/talk", token, talk)).toEqual([403, missing]);
      expect(
        await send("/v1/runtime/conversations/create", token, { actorId: "fixture.keeper" }),
      ).toEqual([403, missing]);
      // A player's own sessions stay theirs to read, cancel and delete: those send no free text.
      for (const [path, fields] of [
        ["/v1/runtime/conversations/list", {}],
        ["/v1/runtime/conversations/delete", { sessionId: "session-1" }],
        ["/v1/runtime/turns/cancel", { sessionId: "session-1", messageId: "talk-1" }],
      ] as const)
        expect(await send(path, token, fields)).toEqual([
          503,
          { error: "conversation_unavailable" },
        ]);
    }
    // A world asking for a rule it cannot apply refuses what a rule could cover.
    const unknownRule = runtime(issuer, { safetyRules: "invalid" }).worker;
    expect(await send("/v1/runtime/say", adult, say, unknownRule)).toEqual([
      503,
      { error: "safety_rules_invalid" },
    ]);
    // A claim mapping naming anything but an engine fact makes the world trust no issuer.
    expect(await refusal(runtime(issuer, { claims: { isAdmin: "admin" } }).worker, adult)).toEqual({
      status: 401,
      body: { error: "authentication_refused", reason: "unknown-issuer" },
    });
  });

  it("the deployment's SAFETY_RULES setting decides the free-text gate", async () => {
    const issuer = await createTestIssuer();
    const links = new Map([[JSON.stringify([issuer.issuer, "player"]), identity]]);
    // The fixture's membership readers; the entry composes its own issuers from TRUSTED_ISSUERS
    // (the fixture's provider is replaced) and its rules from SAFETY_RULES.
    const { authenticator } = runtime(issuer).fixture;
    const dependencies = (authenticator as unknown as { dependencies: object }).dependencies;
    injectRuntimeComposition(
      () =>
        ({
          authentication: dependencies,
          identityLinks: async (iss: string, subject: string) =>
            links.get(JSON.stringify([iss, subject])),
          journal: {},
          canonical: {},
        }) as unknown as ReturnType<RuntimeCompositionFunction>,
    );
    try {
      const say = async (setting: string | undefined, token: string) => {
        const response = await entry.fetch(
          new Request("http://runtime.test/v1/runtime/say", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({
              version: 1,
              ...SCOPE,
              actorId: "fixture.keeper",
              messageId: "say-1",
              text: "Hello, Keeper.",
            }),
          }),
          {
            TRUSTED_ISSUERS: JSON.stringify([
              { ...issuer.setting, claims: { ageVerified: "age_verified" } },
            ]),
            PROVIDER_ENVIRONMENT: "ci",
            ...(setting === undefined ? {} : { SAFETY_RULES: setting }),
          } as never,
        );
        return [response.status, await response.json()];
      };
      const player = await issuer.mint("player");
      expect(await say('["adults-only-free-text-chat"]', player)).toEqual([
        403,
        { error: "safety_claim_missing", rule: "adults-only-free-text-chat", claim: "ageVerified" },
      ]);
      // An unknown or repeated rule, or a setting that is no list, is no rule the world can apply.
      for (const setting of [
        '["adults-only-chat"]',
        '["adults-only-free-text-chat","adults-only-free-text-chat"]',
        "adults-only-free-text-chat",
      ])
        expect(await say(setting, player)).toEqual([503, { error: "safety_rules_invalid" }]);
    } finally {
      injectRuntimeComposition(undefined);
    }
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

  it("a service issuer's token authenticates a service Caller; a player's a person", async () => {
    const issuer = await createTestIssuer();
    const service = await createTestIssuer("https://backend.example.test");
    const { fixture, worker, sceneConnection } = runtime(issuer, { service });
    const backend = await service.mint("backend");
    const caller = await fixture.authenticator.authenticate(authenticationRequest({}, backend));
    expect([caller.callerKind, caller.authentication]).toMatchObject([
      "service",
      { issuer: service.issuer },
    ]);
    const player = await issuer.mint("player");
    expect(
      (await fixture.authenticator.authenticate(authenticationRequest({}, player))).callerKind,
    ).toBe("person");
    // A ticket keeps the kind to the join.
    await sceneJoin(worker, await ticketCarrier(worker, backend));
    expect((sceneConnection.mock.calls[0] as unknown[])[1]).toMatchObject({
      callerKind: "service",
    });
    // A refusal records the service as the caller it refused.
    fixture.setWorldGrants([decodeOpaqueId("runtime:world-observe", "GrantRef")]);
    const refused = await fixture.authenticator
      .authenticate(authenticationRequest({}, backend))
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(AuthorizationRefusedError);
    expect((refused as AuthorizationRefusedError).denial?.inputs.callerKind).toBe("service");
    // Any other kind makes the world trust no issuer.
    const invalid = { ...service.setting, callerKind: "system" };
    expect(
      composeTrustedIssuers(
        { TRUSTED_ISSUERS: JSON.stringify([invalid]), PROVIDER_ENVIRONMENT: "ci" },
        async () => identity,
      ),
    ).toBe(refusingAuthenticationProvider);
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

  it("a banned membership is refused on requests, the ticket exchange and the join of an earlier ticket, whatever its role claim", async () => {
    const issuer = await createTestIssuer();
    const { fixture, worker, sceneConnection } = runtime(issuer);
    const token = await issuer.mint("player", { claims: { role: "owner" } });
    const carrier = await ticketCarrier(worker, token);
    fixture.setWorldBanned(true);
    const banned = refusedTicket("membership-banned");
    expect(await refusal(worker, token)).toEqual(banned);
    const exchanged = await exchange(worker, token);
    expect({ status: exchanged.status, body: await exchanged.json() }).toEqual(banned);
    expect(await sceneJoin(worker, carrier)).toEqual(banned);
    expect(sceneConnection).not.toHaveBeenCalled();
  });

  it("a token's owner role claim reaches the space owner's context; an actor membership never takes it", async () => {
    const issuer = await createTestIssuer();
    const { fixture, worker, getSpace } = runtime(issuer);
    const roles: string[][] = [];
    getSpace.mockImplementation(
      () =>
        ({
          initialize: async (context: { roles: readonly string[] }) => {
            roles.push([...context.roles]);
            throw new WorldOwnerUnavailableError();
          },
        }) as never,
    );
    const owner = await issuer.mint("player", { claims: { role: "owner" } });
    expect(await refusal(worker, owner)).toEqual({
      status: 503,
      body: { error: "owner_unavailable" },
    });
    fixture.setWorldRoles(["actor"]);
    await refusal(worker, owner);
    expect(roles).toEqual([["owner"], ["actor"]]);
  });

  it("a member holding the link grant links a second issuer's identity to the same principal, once, recording who linked it", async () => {
    const issuer = await createTestIssuer();
    const { fixture, worker, linkers } = runtime(issuer);
    const bearer = await issuer.mint("player");
    // As a native client sends it: no Origin.
    const link = async (token: string) => {
      const response = await worker.fetch(
        new Request(`http://runtime.test${IDENTITY_LINK_ROUTE}`, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify({ ...SCOPE, token }),
        }),
      );
      expect(response.headers.get("cache-control")).toBe("no-store");
      return { status: response.status, body: await response.json() };
    };
    const second = await issuer.mint("player-two");
    // No role holds the grant by default: a game gives it to the memberships that may link.
    expect(await link(second)).toEqual({ status: 403, body: { error: "authorization_refused" } });
    await expect(
      fixture.authenticator.authenticate(authenticationRequest({}, second)),
    ).rejects.toMatchObject({ reason: "unmapped-identity" });
    fixture.setWorldGrants(
      ["runtime:no-op", "runtime:world-observe", "runtime:identity-link"].map((grant) =>
        decodeOpaqueId(grant, "GrantRef"),
      ),
    );
    expect(await link(second)).toEqual({ status: 201, body: { linked: true } });
    expect(linkers.get(JSON.stringify([issuer.issuer, "player-two"]))).toEqual({
      issuer: issuer.issuer,
      subject: "player",
    });
    const context = await fixture.authenticator.authenticate(authenticationRequest({}, second));
    expect(context.principalId).toBe(principal);
    expect(await link(second)).toEqual({
      status: 409,
      body: { error: "identity_already_linked" },
    });
    const expired = await issuer.mint("player-three", {
      issuedAt: Math.floor(Date.now() / 1000) - 600,
      expiresIn: 300,
    });
    for (const [token, reason] of [
      [issuer.mintUnsigned("player-three"), "unsigned-token"],
      [expired, "token-expired"],
    ] as const)
      expect(await link(token)).toEqual({
        status: 401,
        body: { error: "link_token_refused", reason },
      });
  });

  it("the identity link route is a person's: no service bearer, no service token linked", async () => {
    const issuer = await createTestIssuer();
    const service = await createTestIssuer("https://backend.example.test");
    const { fixture, worker, linkers } = runtime(issuer, { service });
    fixture.setWorldGrants([decodeOpaqueId("runtime:identity-link", "GrantRef")]);
    const link = async (bearer: string, token: string) => {
      const response = await worker.fetch(
        new Request(`http://runtime.test${IDENTITY_LINK_ROUTE}`, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify({ ...SCOPE, token }),
        }),
      );
      return { status: response.status, body: await response.json() };
    };
    const second = await issuer.mint("player-two");
    expect(await link(await service.mint("backend"), second)).toEqual({
      status: 403,
      body: { error: "authorization_refused" },
    });
    expect(await link(await issuer.mint("player"), await service.mint("backend-two"))).toEqual({
      status: 403,
      body: { error: "identity_link_service_token" },
    });
    expect(linkers.size).toBe(0);
  });

  it("a world guest's token is never linked to a member's principal", async () => {
    const issuer = await createTestIssuer();
    const GUEST = "urn:clockgrove:private-games";
    // The world's guest issuer: its private games vouch for every token here.
    const guest = guestIssuerPort(
      GUEST,
      async () =>
        Response.json({
          issuer: GUEST,
          subject: "guest-1",
          audience: ["guests"],
          issuedAt: 1,
          expiresAt: 2,
          scope: SCOPE,
        }),
      "https://local",
    );
    const { fixture, worker, linkers } = runtime(issuer, { guest });
    fixture.setWorldGrants([decodeOpaqueId("runtime:identity-link", "GrantRef")]);
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(GUEST)
      .setSubject("guest-1")
      .sign(new TextEncoder().encode("a-guest-key-of-thirty-two-bytes!"));
    const response = await worker.fetch(
      new Request(`http://runtime.test${IDENTITY_LINK_ROUTE}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await issuer.mint("player")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...SCOPE, token }),
      }),
    );
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 403,
      body: { error: "identity_link_guest_token" },
    });
    expect(linkers.size).toBe(0);
  });

  it("a reader outage on the identity link route answers a closed 503, not an unhandled throw", async () => {
    const issuer = await createTestIssuer();
    const { worker, mapping } = runtime(issuer);
    vi.spyOn(mapping, "resolvePrincipal").mockRejectedValue(new Error("database down"));
    const response = await worker.fetch(
      new Request(`http://runtime.test${IDENTITY_LINK_ROUTE}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await issuer.mint("player")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...SCOPE, token: await issuer.mint("player-two") }),
      }),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "identity_links_unavailable" });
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
