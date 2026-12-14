import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { InMemoryRuntimeLogger, TokenRefusedError } from "@clockgrove/application";
import { SignJWT } from "jose";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { trustedIssuerKeys, workerSecrets, workerVariables } from "../../../scripts/ci/deploy.mjs";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { roleConnections } from "../../../scripts/ci/deployment-authority.mjs";
import { mintTestOwnerToken } from "../local/hosted-fixture.js";
import { createTestIssuer } from "../local/test-issuer.js";
import * as native from "../src/cloudflare-entry.js";
import { composeTrustedIssuers, refusingAuthenticationProvider } from "../src/trusted-issuers.js";
import { authenticationFixture } from "./auth-fixture.js";

it("trusts no issuer unless every trusted issuer setting is valid", async () => {
  const test = (await createTestIssuer()).setting;
  const links = async () => undefined;
  const key = "k".repeat(43);
  const shared = { kind: "shared-key", issuer: "https://game.example.test", audience: "world" };
  const settings = (list: unknown, keys?: unknown, environment = "ci") => ({
    TRUSTED_ISSUERS: JSON.stringify(list),
    ...(keys === undefined ? {} : { TRUSTED_ISSUER_KEYS: JSON.stringify(keys) }),
    PROVIDER_ENVIRONMENT: environment,
  });
  expect(composeTrustedIssuers(settings([test]), links)).not.toBe(refusingAuthenticationProvider);
  expect(
    composeTrustedIssuers(settings([shared], { [shared.issuer]: key }, "production"), links),
  ).not.toBe(refusingAuthenticationProvider);
  for (const [env, identityLinks] of [
    [{}, links],
    [settings([test]), undefined],
    [settings([test], undefined, "production"), links],
    [settings([{ kind: "oidc", issuer: "http://idp.example.test", audience: "world" }]), links],
    [settings([shared]), links],
    [settings([shared], { [shared.issuer]: "too-short" }), links],
    [settings([test, test]), links],
    [settings([{ ...test, kind: "none" }]), links],
    [{ TRUSTED_ISSUERS: "{", PROVIDER_ENVIRONMENT: "ci" }, links],
  ] as const)
    expect(composeTrustedIssuers(env, identityLinks)).toBe(refusingAuthenticationProvider);
});

it("never lets an injected test provider bypass the configured authentication", () => {
  const injected = authenticationFixture().provider;
  native.injectRuntimeComposition(
    () =>
      ({
        authentication: { provider: injected },
        journal: {},
        canonical: {},
      }) as unknown as ReturnType<native.RuntimeCompositionFunction>,
  );
  try {
    const env = {
      HYPERDRIVE: { connectionString: "postgres://localhost/test" },
    } as native.RuntimeEnvironment;
    expect(native.composeRuntime(env).authentication.provider).toBe(refusingAuthenticationProvider);
  } finally {
    native.injectRuntimeComposition(undefined);
  }
});

it("logs a failed Queue delivery once through the composed logger, by transport identity", async () => {
  const sink = new InMemoryRuntimeLogger();
  const failing = {
    // A serialization failure (SQLSTATE 40001) whose text must not reach the log.
    consume: () => Promise.reject(Object.assign(new Error("private body"), { code: "40001" })),
  };
  native.injectRuntimeComposition(
    () =>
      ({
        authentication: { codeVersion: "release-1" },
        journal: {},
        canonical: {},
        consumers: { worldReactions: failing },
        logger: sink,
      }) as unknown as ReturnType<native.RuntimeCompositionFunction>,
  );
  try {
    const retries: unknown[] = [];
    await native.default.queue(
      {
        queue: "clockgrove-ci-world-reactions",
        messages: [
          {
            id: "transport-1",
            body: { private: "must-never-be-logged" },
            attempts: 2,
            ack: () => retries.push("ack"),
            retry: (options) => retries.push(options),
          },
        ],
      },
      {
        WORLD_REACTIONS_QUEUE_NAME: "clockgrove-ci-world-reactions",
        COGNITIVE_INDEXING_QUEUE_NAME: "clockgrove-ci-cognitive-indexing",
        EXTERNAL_EFFECTS_QUEUE_NAME: "clockgrove-ci-external-effects",
        PROVIDER_ENVIRONMENT: "ci",
      } as native.RuntimeEnvironment,
    );
    expect(retries).toEqual([{ delaySeconds: 2 }]);
    expect(sink.records.map(({ timestamp, ...record }) => record)).toEqual([
      {
        schemaVersion: 6,
        level: "warn",
        event: "world_reactions_delivery_failed",
        channel: "world-reactions",
        transportMessageId: "transport-1",
        attempt: 2,
        failureClass: "transient",
        retryable: true,
        disposition: "retry-or-dlq",
        codeVersion: "release-1",
        environment: "ci",
      },
    ]);
  } finally {
    native.injectRuntimeComposition(undefined);
  }
});

// Issue 679: a deployed world has no local clock; it refuses the advance before composing anything.
it("refuses the local clock advance in a deployed world", async () => {
  const response = await native.default.fetch(
    new Request("https://world.example.test/v1/runtime/clock/advance", {
      method: "POST",
      body: JSON.stringify({ spanMs: 1 }),
    }),
    { PROVIDER_ENVIRONMENT: "production" } as native.RuntimeEnvironment,
  );
  expect([response.status, await response.json()]).toEqual([
    404,
    { error: "local_clock_unavailable" },
  ]);
});

const composedProvider = (env: object) =>
  native.composeRuntime(env as unknown as native.RuntimeEnvironment).authentication.provider;
const json = async (relative: string) =>
  JSON.parse(await readFile(new URL(`../../../${relative}`, import.meta.url), "utf8"));

it("accepts the test issuer's token in the staging Worker configuration the deploy builds", async () => {
  const config = await json("worlds/fixture/deploy/environments/staging.json");
  const wrangler = await json("worlds/fixture/deploy/wrangler/staging.json");
  const { database } = config.resources;
  const { testOwner, trustedIssuers } = config.authentication;
  const password = () => randomBytes(16).toString("hex");
  const key = randomBytes(32);
  const keys = JSON.stringify({ [testOwner.issuer]: key.toString("base64url") });
  const connections = roleConnections(
    {
      project_id: "project",
      branch_id: "branch",
      host: "staging-database.example.test",
      database: database.database,
      roles: Object.fromEntries(
        Object.entries(database.roles).map(([role, name]) => [
          role,
          { name, password: password() },
        ]),
      ),
    },
    config,
  );
  const secrets = workerSecrets(
    password().repeat(2),
    connections,
    trustedIssuerKeys(trustedIssuers, keys),
    undefined,
  );
  // workerd's deployed Hyperdrive binding (cloudflare-internal:hyperdrive): independent random
  // placeholders for role, password and database behind a `<id>.hyperdrive.local` host.
  const hex = () => randomBytes(16).toString("hex");
  const hyperdrive = new URL(`postgresql://${hex()}.hyperdrive.local:5432`);
  hyperdrive.username = hex();
  hyperdrive.password = hex();
  hyperdrive.pathname = `/${hex()}`;
  hyperdrive.searchParams.set("sslmode", "disable");
  const env = {
    ...workerVariables(config, wrangler.vars),
    ...secrets,
    HYPERDRIVE: { connectionString: hyperdrive.toString() },
  };

  // A direct canonical connection is still held to the runtime role on the authority's database.
  const direct = new URL(secrets.MANAGEMENT_DATABASE_URL);
  direct.username = "clockgrove_runtime";
  expect(composedProvider({ ...env, HYPERDRIVE: { connectionString: `${direct}` } })).not.toBe(
    refusingAuthenticationProvider,
  );
  direct.pathname = "/another_database";
  expect(composedProvider({ ...env, HYPERDRIVE: { connectionString: `${direct}` } })).toBe(
    refusingAuthenticationProvider,
  );

  // What staging saw: without the issuer keys every token is `unknown-issuer`.
  const { TRUSTED_ISSUER_KEYS: _, ...withoutKeys } = env;
  expect(composedProvider(withoutKeys)).toBe(refusingAuthenticationProvider);

  const staging = composedProvider(env);
  expect(staging).not.toBe(refusingAuthenticationProvider);
  // A world names its own environments: its production composes as staging does; a malformed name
  // leaves no identity links, so every token is refused.
  expect(composedProvider({ ...env, PROVIDER_ENVIRONMENT: "production" })).not.toBe(
    refusingAuthenticationProvider,
  );
  for (const name of ["Production", "", "production!"])
    expect(composedProvider({ ...env, PROVIDER_ENVIRONMENT: name })).toBe(
      refusingAuthenticationProvider,
    );
  const verify = staging?.verifyToken?.bind(staging);
  if (verify === undefined) throw new Error("the composed provider verifies no token");
  const issuer = trustedIssuers.find((t: { issuer: string }) => t.issuer === testOwner.issuer);
  const { token } = await mintTestOwnerToken(issuer, testOwner.subject, keys, 30);
  await expect(verify(token)).resolves.toMatchObject({
    issuer: testOwner.issuer,
    subject: testOwner.subject,
  });

  const past = Math.floor(Date.now() / 1000) - 120;
  const expired = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer.issuer)
    .setAudience(issuer.audience)
    .setSubject(testOwner.subject)
    .setIssuedAt(past)
    .setExpirationTime(past + 30)
    .sign(key);
  const refusal = await verify(expired).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(TokenRefusedError);
  expect((refusal as TokenRefusedError).reason).toBe("token-expired");
});
