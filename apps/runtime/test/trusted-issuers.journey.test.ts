// Issue 669: every request and scene connection is authenticated by a token from one of the world's
// trusted issuers. One test per claim, through the runtime's HTTP surface, with tokens signed by the
// built-in test issuer (or a game backend's shared key, or an OIDC issuer served by a local fetch).
import { decodeOpaqueId, SCENE_CREDENTIAL_PREFIX, SCENE_PROTOCOL } from "@clockgrove/contracts";
import { SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCAL_TEST_PRINCIPALS } from "../local/test-auth.js";
import { createTestIssuer, type TestIssuer } from "../local/test-issuer.js";
import { composeTrustedIssuers, oidcIssuer, TrustedIssuers } from "../src/trusted-issuers.js";
import { RuntimeWorker } from "../src/worker.js";
import { authenticationFixture, authenticationRequest } from "./auth-fixture.js";

const identity = decodeOpaqueId("identity-runtime", "ExternalIdentityId");
const principal = LOCAL_TEST_PRINCIPALS.observer.principalId;
const GAME = "https://game.example.test";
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
  const worker = new RuntimeWorker(fixture.authenticator, { getSpace, sceneConnection });
  return { fixture, worker, sceneConnection };
}

/** A scene stream join as a native client sends it: no Origin, the token in the subprotocol. */
function sceneJoin(token: string): Request {
  const url = new URL("http://runtime.test/v1/projection");
  for (const [key, value] of Object.entries({
    tenantId: "tenant-runtime",
    worldId: "world-runtime",
    timelineId: "timeline-runtime",
    spaceId: "space-runtime",
  }))
    url.searchParams.set(key, value);
  return new Request(url, {
    headers: {
      upgrade: "websocket",
      "sec-websocket-protocol": `${SCENE_PROTOCOL}, ${SCENE_CREDENTIAL_PREFIX}${token}`,
    },
  });
}

async function refusal(worker: RuntimeWorker, token: string) {
  const response = await worker.fetch(authenticationRequest({}, token));
  return { status: response.status, body: await response.json() };
}

describe("trusted issuers", () => {
  afterEach(() => vi.useRealTimers());

  it("a valid token from a trusted issuer connects to the scene stream and authenticates requests", async () => {
    const issuer = await createTestIssuer();
    const { fixture, worker, sceneConnection } = runtime(issuer);
    const token = await issuer.mint("player");
    expect((await worker.fetch(sceneJoin(token))).status).toBe(204);
    expect(sceneConnection).toHaveBeenCalledOnce();
    const context = await fixture.authenticator.authenticate(authenticationRequest({}, token));
    expect(context.principalId).toBe(principal);
    expect(context.externalIdentityId).toBe("identity-runtime");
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
    expect((await worker.fetch(sceneJoin(token))).status).toBe(401);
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

  it("an OIDC issuer is checked through its published keys and key rotation is followed", async () => {
    const IDP = "https://idp.example.test";
    const before = await createTestIssuer(IDP, "world");
    const after = await createTestIssuer(IDP, "world");
    let published = before.setting.jwks;
    const fetches: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      fetches.push(url);
      if (url === `${IDP}/.well-known/openid-configuration`)
        return Response.json({ issuer: IDP, jwks_uri: `${IDP}/keys` });
      if (url === `${IDP}/keys`) return Response.json(published);
      return new Response(null, { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    const provider = new TrustedIssuers(
      [oidcIssuer({ issuer: IDP, audience: "world" }, { fetch })],
      async (iss, subject) => (iss === IDP && subject === "player" ? identity : undefined),
    );
    expect((await provider.authenticate(await before.mint("player"))).externalIdentityId).toBe(
      identity,
    );
    // The issuer rotates its signing key; a token under the new key makes the runtime refetch.
    published = after.setting.jwks;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31_000);
    expect((await provider.authenticate(await after.mint("player"))).externalIdentityId).toBe(
      identity,
    );
    expect(fetches).toEqual([
      `${IDP}/.well-known/openid-configuration`,
      `${IDP}/keys`,
      `${IDP}/keys`,
    ]);
  });
});
