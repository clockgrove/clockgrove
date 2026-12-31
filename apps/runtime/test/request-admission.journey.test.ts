// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: A hosted Worker refuses plain HTTP on every host with 403 https_required, and keys
//   each request's budget by token subject, else client IP, refusing an exhausted one with 429 and
//   retry-after 60.

import { DatabaseSync } from "node:sqlite";
import { SignJWT } from "jose";
import { expect, it } from "vitest";
import { visitorSql } from "../local/living-guests.js";
import * as native from "../src/cloudflare-entry.js";
import { signConnectionTicket } from "../src/connection-tickets.js";
import { hostedGuests } from "../src/hosted-guests.js";

const recordingLimit = (success: boolean) => {
  const keys: string[] = [];
  return { keys, limit: async ({ key }: { key: string }) => (keys.push(key), { success }) };
};

// A game backend the world trusts, signing its guests' tokens with a shared key.
const GAME = "https://game.example.test";
const AUDIENCE = "harbour-players";
const GAME_KEY = new TextEncoder().encode("a-game-backend-key-of-32-bytes!!");
const FORGED_KEY = new TextEncoder().encode("not-the-game-backend-key-32-byte");
const ORIGIN = "https://world.example.test";

const token = (subject: string, key = GAME_KEY) =>
  new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(GAME)
    .setAudience(AUDIENCE)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(key);

const hosted = (limit: ReturnType<typeof recordingLimit>, origin = ORIGIN) => ({
  PROVIDER_ENVIRONMENT: "production",
  RUNTIME_ORIGIN: origin,
  TRUSTED_ISSUERS: JSON.stringify([{ kind: "shared-key", issuer: GAME, audience: AUDIENCE }]),
  TRUSTED_ISSUER_KEYS: JSON.stringify({ [GAME]: Buffer.from(GAME_KEY).toString("base64url") }),
  CLIENT_ORIGINS: JSON.stringify(["https://play.example.test"]),
  REQUEST_LIMIT: limit,
});

const fetchWith = (request: Request, env: object) =>
  native.default.fetch(request, env as native.RuntimeEnvironment);

const answer = async (response: Response) => [
  response.status,
  response.headers.get("retry-after"),
  await response.json(),
];

it("refuses plain HTTP on every host of a hosted Worker, a CORS preflight too, before counting it", async () => {
  const limit = recordingLimit(true);
  const env = hosted(limit);
  for (const host of ["world.example.test", "clockgrove-prod.workers.dev"]) {
    expect(await answer(await fetchWith(new Request(`http://${host}/v1/health`), env))).toEqual([
      403,
      null,
      { error: "https_required" },
    ]);
    const preflight = new Request(`http://${host}/v1/health`, {
      method: "OPTIONS",
      headers: { origin: "https://play.example.test", "access-control-request-method": "POST" },
    });
    expect(await answer(await fetchWith(preflight, env))).toEqual([
      403,
      null,
      { error: "https_required" },
    ]);
  }
  expect(limit.keys).toEqual([]);
});

it("counts each verified subject apart behind one IP, charges a forged or invalid token to the IP, and refuses with 429", async () => {
  const limit = recordingLimit(false);
  const call = (authorization?: string, env: object = hosted(limit)) =>
    fetchWith(
      new Request(`${ORIGIN}/v1/runtime/clock/advance`, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.9",
          ...(authorization && { authorization }),
        },
      }),
      env,
    );
  const responses = [
    await call(`Bearer ${await token("guest-a")}`),
    await call(`Bearer ${await token("guest-b")}`),
    await call(),
    await call("Bearer not-a-jwt"),
    // Claims guest-a's subject, but the game backend did not sign it.
    await call(`Bearer ${await token("guest-a", FORGED_KEY)}`),
    // The same guest at another world counts against that world's budget alone.
    await call(`Bearer ${await token("guest-a")}`, hosted(limit, "https://cove.example.test")),
  ];
  expect(limit.keys).toEqual([
    "https://world.example.test sub:https://game.example.test guest-a",
    "https://world.example.test sub:https://game.example.test guest-b",
    "https://world.example.test ip:203.0.113.9",
    "https://world.example.test ip:203.0.113.9",
    "https://world.example.test ip:203.0.113.9",
    "https://cove.example.test sub:https://game.example.test guest-a",
  ]);
  for (const response of responses)
    expect(await answer(response)).toEqual([429, "60", { error: "rate_limited" }]);
});

it("passes an admitted request on to routing and answers an HTTPS CORS preflight uncounted", async () => {
  const limit = recordingLimit(true);
  const env = hosted(limit);
  const advance = new Request(`${ORIGIN}/v1/runtime/clock/advance`, {
    method: "POST",
    headers: { "cf-connecting-ip": "198.51.100.4" },
  });
  expect(await answer(await fetchWith(advance, env))).toEqual([
    404,
    null,
    { error: "local_clock_unavailable" },
  ]);
  const preflight = new Request(`${ORIGIN}/v1/health`, {
    method: "OPTIONS",
    headers: { origin: "https://play.example.test", "access-control-request-method": "POST" },
  });
  expect((await fetchWith(preflight, env)).status).toBe(204);
  expect(limit.keys).toEqual(["https://world.example.test ip:198.51.100.4"]);
});

// A scene upgrade's connection ticket, signed as the runtime signs one for a verified caller: `sub`
// is its Management link, `caller` the subject its token named.
const SIGNING_SECRET = "a-runtime-signing-secret-32-byte";
const auth = { issuer: GAME, authenticatedAt: 0, expiresAt: 4_102_444_800_000 };
const ticket = (caller: string | undefined, secret = SIGNING_SECRET) =>
  new SignJWT({ auth, ...(caller === undefined ? {} : { caller }) })
    .setProtectedHeader({ alg: "HS256", typ: "clockgrove-ticket+jwt" })
    .setIssuer("clockgrove:connection-ticket")
    .setAudience("clockgrove:scene")
    .setSubject("identity-link")
    .setIssuedAt()
    .setJti(crypto.randomUUID())
    .setExpirationTime("1m")
    .sign(new TextEncoder().encode(secret));

it("counts each scene upgrade's verified ticket caller apart behind one IP, and an invalid ticket against the IP", async () => {
  const limit = recordingLimit(false);
  const env = { ...hosted(limit), RUNTIME_SIGNING_SECRET: SIGNING_SECRET };
  const upgrade = (carrier: string) =>
    fetchWith(
      new Request(`${ORIGIN}/v1/scene`, {
        headers: {
          "cf-connecting-ip": "203.0.113.9",
          upgrade: "websocket",
          "sec-websocket-protocol": `clockgrove.scene.v1, clockgrove.ticket.${carrier}`,
        },
      }),
      env,
    );
  const responses = [
    await upgrade(await ticket("guest-a")),
    await upgrade(await ticket("guest-b")),
    await upgrade(await ticket("guest-a", "not-the-runtime-signing-secret!!")),
    await upgrade(await ticket(undefined)),
    await upgrade("not-a-ticket"),
    // The runtime's own signer carries the token subject, never the identity link, as the caller.
    await upgrade(
      (
        await signConnectionTicket(SIGNING_SECRET, {
          identity: { externalIdentityId: "link-7", authentication: auth, tokenSubject: "guest-a" },
          scope: { tenantId: "t", worldId: "w", timelineId: "l", spaceId: "s" },
        } as unknown as Parameters<typeof signConnectionTicket>[1])
      ).ticket,
    ),
  ];
  expect(limit.keys).toEqual([
    "https://world.example.test sub:https://game.example.test guest-a",
    "https://world.example.test sub:https://game.example.test guest-b",
    "https://world.example.test ip:203.0.113.9",
    "https://world.example.test ip:203.0.113.9",
    "https://world.example.test ip:203.0.113.9",
    "https://world.example.test sub:https://game.example.test guest-a",
  ]);
  for (const response of responses)
    expect(await answer(response)).toEqual([429, "60", { error: "rate_limited" }]);
});

it("charges a guest request with an unverified bearer to the IP when no issuer can verify it", async () => {
  const limit = recordingLimit(false);
  const create = () =>
    new Request(`${ORIGIN}/v1/guests/guest`, {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.9", authorization: "Bearer not-a-jwt" },
    });
  // A world without a guest issuer answers at its entry.
  expect(await answer(await fetchWith(create(), hosted(limit)))).toEqual([
    429,
    "60",
    { error: "rate_limited" },
  ]);
  // When the definition is missing the guest object answers before loading its verifier.
  using db = new DatabaseSync(":memory:");
  const host = hostedGuests(visitorSql(db), hosted(limit));
  const request = create();
  request.headers.set("clockgrove-guest-digest", "0".repeat(64));
  expect(await answer(await host.fetch(request))).toEqual([429, "60", { error: "rate_limited" }]);
  expect(limit.keys).toEqual([
    "https://world.example.test ip:203.0.113.9",
    "https://world.example.test ip:203.0.113.9",
  ]);
});
