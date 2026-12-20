import { SignJWT } from "jose";
import { expect, it } from "vitest";
import * as native from "../src/cloudflare-entry.js";

const recordingLimit = (success: boolean) => {
  const keys: string[] = [];
  return { keys, limit: async ({ key }: { key: string }) => (keys.push(key), { success }) };
};

const token = (issuer: string, subject: string) =>
  new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer)
    .setSubject(subject)
    .setExpirationTime("5m")
    .sign(new Uint8Array(32).fill(7));

const fetchWith = (request: Request, env: object) =>
  native.default.fetch(request, env as native.RuntimeEnvironment);

const answer = async (response: Response) => [
  response.status,
  response.headers.get("retry-after"),
  await response.json(),
];

it("refuses plain HTTP on every host of a hosted Worker before counting it", async () => {
  const limit = recordingLimit(true);
  const env = { PROVIDER_ENVIRONMENT: "production", REQUEST_LIMIT: limit };
  for (const host of ["world.example.test", "clockgrove-prod.workers.dev"])
    expect(await answer(await fetchWith(new Request(`http://${host}/v1/health`), env))).toEqual([
      403,
      null,
      { error: "https_required" },
    ]);
  expect(limit.keys).toEqual([]);
});

it("counts each token subject apart behind one IP, the IP without a token, and refuses with 429", async () => {
  const limit = recordingLimit(false);
  const env = { PROVIDER_ENVIRONMENT: "production", REQUEST_LIMIT: limit };
  const call = (authorization?: string) =>
    fetchWith(
      new Request("https://world.example.test/v1/runtime/clock/advance", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.9",
          ...(authorization && { authorization }),
        },
      }),
      env,
    );
  const issuer = "https://game.example.test";
  const responses = [
    await call(`Bearer ${await token(issuer, "guest-a")}`),
    await call(`Bearer ${await token(issuer, "guest-b")}`),
    await call(),
    await call("Bearer not-a-jwt"),
  ];
  expect(limit.keys).toEqual([
    "sub:https://game.example.test guest-a",
    "sub:https://game.example.test guest-b",
    "ip:203.0.113.9",
    "ip:203.0.113.9",
  ]);
  for (const response of responses)
    expect(await answer(response)).toEqual([429, "60", { error: "rate_limited" }]);
});

it("passes an admitted request on to routing and answers a CORS preflight uncounted", async () => {
  const limit = recordingLimit(true);
  const env = { PROVIDER_ENVIRONMENT: "production", REQUEST_LIMIT: limit };
  const advance = new Request("https://world.example.test/v1/runtime/clock/advance", {
    method: "POST",
    headers: { "cf-connecting-ip": "198.51.100.4" },
  });
  expect(await answer(await fetchWith(advance, env))).toEqual([
    404,
    null,
    { error: "local_clock_unavailable" },
  ]);
  const preflight = new Request("http://world.example.test/v1/health", {
    method: "OPTIONS",
    headers: { origin: "https://play.example.test", "access-control-request-method": "POST" },
  });
  expect((await fetchWith(preflight, env)).status).toBe(204);
  expect(limit.keys).toEqual(["ip:198.51.100.4"]);
});
