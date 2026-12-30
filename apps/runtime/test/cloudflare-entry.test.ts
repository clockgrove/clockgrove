// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 0
// test-claim: Trusts no issuer unless every trusted issuer setting is valid, and the staging Worker
//   configuration the deploy builds accepts the test issuer's token and refuses it once expired;
//   the Worker itself creates a place's owner before another owner asks for it
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { InMemoryRuntimeLogger, TokenRefusedError } from "@clockgrove/application";
import { SignJWT } from "jose";
import { expect, it, vi } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { trustedIssuerKeys, workerSecrets, workerVariables } from "../../../scripts/ci/deploy.mjs";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { roleConnections } from "../../../scripts/ci/deployment-authority.mjs";
import { mintTestOwnerToken } from "../local/hosted-fixture.js";
import { createTestIssuer } from "../local/test-issuer.js";
import * as native from "../src/cloudflare-entry.js";
import { runsBesideDatabase } from "../src/owner-creation.js";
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
        schemaVersion: 11,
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

it("refuses wall time advances in a deployed world", async () => {
  const response = await native.default.fetch(
    new Request("https://world.example.test/v1/runtime/clock/advance-wall", {
      method: "POST",
      body: JSON.stringify({ spanMs: 60_000 }),
    }),
    { PROVIDER_ENVIRONMENT: "production" } as native.RuntimeEnvironment,
  );
  expect([response.status, await response.json()]).toEqual([
    404,
    { error: "local_clock_unavailable" },
  ]);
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
  const env = {
    ...workerVariables(config, wrangler.vars),
    ...secrets,
    HYPERDRIVE: { connectionString: placeholderBinding() },
  };

  // What staging saw: without the issuer keys every token is `unknown-issuer`.
  const { TRUSTED_ISSUER_KEYS: _, ...withoutKeys } = env;
  expect(composedProvider(withoutKeys)).toBe(refusingAuthenticationProvider);

  const staging = composedProvider(env);
  expect(staging).not.toBe(refusingAuthenticationProvider);
  // A caller is remembered (issue 1970) only under the issuer keys that verified it, and a
  // provider that refuses every token remembers no one.
  const memory = (settings: object) =>
    native.composeRuntime(settings as unknown as native.RuntimeEnvironment).authentication.memory;
  expect(memory(withoutKeys)).toBeUndefined();
  const rotated = {
    ...env,
    TRUSTED_ISSUER_KEYS: JSON.stringify({
      [testOwner.issuer]: randomBytes(32).toString("base64url"),
    }),
  };
  const remembered = await memory(env)?.caller("token");
  expect(remembered).toMatch(/^[0-9a-f]{64}$/u);
  expect(await memory(env)?.caller("token")).toBe(remembered);
  const rotatedMemory = memory(rotated);
  expect(rotatedMemory).toBeDefined();
  expect(await rotatedMemory?.caller("token")).not.toBe(remembered);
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

const hex = () => randomBytes(16).toString("hex");
/** A PostgreSQL URL, built in parts: the source holds no URL with a credential in it. */
const postgresUrl = (authority: string, role: string, password = hex()) => {
  const url = new URL(`postgresql://${authority}`);
  url.username = role;
  url.password = password;
  return url.toString();
};
/**
 * What the pinned workerd's `cloudflare-internal:hyperdrive` module gives a Worker: independent
 * random placeholders for role, password, host label and database, as a probe of it printed them.
 */
const placeholderBinding = () =>
  postgresUrl(`${hex()}.workers.alt:5432/${hex()}?sslmode=disable`, hex());
/** What Miniflare's Hyperdrive binding gives a local Worker: the origin's own role and database. */
const localBinding = (role: string, database: string) =>
  postgresUrl(`${hex()}.hyperdrive.local:5432/${database}?sslmode=disable`, role);
const direct = (role: string, database = "world", password?: string) =>
  postgresUrl(`authority.example.test/${database}?sslmode=verify-full`, role, password);
/** A Worker environment whose identity configuration is valid, but for its canonical connection. */
const identityEnvironment = (environment: string) => {
  const issuer = "https://game.example.test";
  return {
    MANAGEMENT_DATABASE_URL: direct("clockgrove_management_reader"),
    WORLD_AUTHORIZATION_DATABASE_URL: direct("clockgrove_world_reader"),
    TRUSTED_ISSUERS: JSON.stringify([{ kind: "shared-key", issuer, audience: "world" }]),
    TRUSTED_ISSUER_KEYS: JSON.stringify({ [issuer]: randomBytes(32).toString("base64url") }),
    PROVIDER_ENVIRONMENT: environment,
  };
};
const refusalReason = (provider: ReturnType<typeof composedProvider>, credential: string) =>
  provider.authenticate(credential).then(
    () => "accepted",
    (error: unknown) => (error as TokenRefusedError).reason,
  );

it("takes a deployed Hyperdrive binding's connection string as opaque", () => {
  for (const environment of ["staging", "development"]) {
    const env = identityEnvironment(environment);
    for (const connectionString of [
      placeholderBinding(),
      localBinding("clockgrove_runtime", "world"),
      // Nothing but the scheme is read: any role, host, port, database, parameters or fragment.
      postgresUrl("[2001:db8::1]:6543/c%2Fd?options=e&application_name=f#g", "a", "b"),
      "postgres://binding",
    ])
      expect(composedProvider({ ...env, HYPERDRIVE: { connectionString } })).not.toBe(
        refusingAuthenticationProvider,
      );
    for (const connectionString of [undefined, "", "not a URL", "mysql://c.workers.alt/d"])
      expect(composedProvider({ ...env, HYPERDRIVE: { connectionString } })).toBe(
        refusingAuthenticationProvider,
      );
    expect(composedProvider(env)).toBe(refusingAuthenticationProvider);
    // The direct authority connections are still checked in full.
    expect(
      composedProvider({
        ...env,
        HYPERDRIVE: { connectionString: placeholderBinding() },
        MANAGEMENT_DATABASE_URL: direct("clockgrove_runtime"),
      }),
    ).toBe(refusingAuthenticationProvider);
  }
});

it("charges ordinary guest bearer requests to the verified guest subject", async () => {
  const issuer = "urn:clockgrove:private-games";
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer)
    .sign(randomBytes(32));
  const limit = vi.fn(async () => ({ success: false }));
  const env = {
    RUNTIME_ORIGIN: "https://world.test",
    REQUEST_LIMIT: { limit },
    PRIVATE_GAMES: {
      fetch: async () =>
        Response.json({
          issuer,
          subject: "visitor",
          audience: ["world"],
          issuedAt: 1,
          expiresAt: 2,
          scope: { tenantId: "tenant", worldId: "world", timelineId: "timeline", spaceId: "space" },
        }),
    },
  } as unknown as native.RuntimeEnvironment;
  const response = await native.default.fetch(
    new Request("https://world.test/v1/runtime/commands", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  expect(response.status).toBe(429);
  expect(limit).toHaveBeenCalledWith({
    key: "https://world.test sub:urn:clockgrove:private-games visitor",
  });
});

it("admits guests only over the guest admission role's own connection", () => {
  const env = {
    ...identityEnvironment("staging"),
    HYPERDRIVE: { connectionString: placeholderBinding() },
  };
  const composed = (overrides: object) =>
    native.composeRuntime({ ...env, ...overrides } as unknown as native.RuntimeEnvironment);
  // Without its connection the Management reader links identities but admits no guest.
  const without = composed({});
  expect(without.identityLinking?.linkIdentity).toBeTypeOf("function");
  expect(without.identityLinking?.admitGuest).toBeUndefined();
  expect(
    composed({ GUEST_ADMISSION_DATABASE_URL: direct("clockgrove_guest_admission") }).identityLinking
      ?.admitGuest,
  ).toBeTypeOf("function");
  for (const refused of [
    direct("clockgrove_management_reader"),
    direct("clockgrove_guest_admission", "another_database"),
    postgresUrl("elsewhere.example.test/world?sslmode=verify-full", "clockgrove_guest_admission"),
    postgresUrl("authority.example.test/world?sslmode=require", "clockgrove_guest_admission"),
  ]) {
    const linking = composed({ GUEST_ADMISSION_DATABASE_URL: refused }).identityLinking;
    expect(linking?.admitGuest).toBeUndefined();
    // A bad guest connection turns off guest admission only.
    expect(linking?.linkIdentity).toBeTypeOf("function");
  }
});

it("holds a local or ci canonical connection to the runtime role on the authority's database", () => {
  for (const environment of ["local", "ci"]) {
    const env = identityEnvironment(environment);
    const provider = (connectionString: string) =>
      composedProvider({ ...env, HYPERDRIVE: { connectionString } });
    for (const accepted of [
      direct("clockgrove_runtime"),
      localBinding("clockgrove_runtime", "world"),
    ])
      expect(provider(accepted)).not.toBe(refusingAuthenticationProvider);
    for (const refused of [
      direct("clockgrove_management_reader"),
      direct("clockgrove_runtime", "another_database"),
      // Its host earns a connection nothing: the role and the database are read from it too.
      localBinding("clockgrove_management_reader", "world"),
      localBinding("clockgrove_runtime", "another_database"),
      // A deployed binding's placeholders name no role: only a deployed environment takes them.
      placeholderBinding(),
    ])
      expect(provider(refused)).toBe(refusingAuthenticationProvider);
  }
});

// The cloud suite's first request with a credential relies on this difference.
it("answers a credential that is no token by whether it has identity configuration", async () => {
  const env = identityEnvironment("staging");
  const configured = composedProvider({
    ...env,
    HYPERDRIVE: { connectionString: placeholderBinding() },
  });
  expect(await refusalReason(configured, "not-a-token")).toBe("malformed-token");
  const unconfigured = composedProvider({ ...env, HYPERDRIVE: { connectionString: "mysql://a" } });
  expect(await refusalReason(unconfigured, "not-a-token")).toBe("unknown-issuer");
});

it("logs why identity configuration is unavailable, once for each cause and with no connection", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    // A fresh isolate: the causes it has logged are its own.
    vi.resetModules();
    const isolate: typeof native = await import("../src/cloudflare-entry.js");
    const env = identityEnvironment("staging");
    const secret = hex();
    const compose = (overrides: object) =>
      isolate.composeRuntime({ ...env, ...overrides } as unknown as native.RuntimeEnvironment);
    const binding = {
      HYPERDRIVE: { connectionString: direct("role", secret, secret).replace(/^[a-z]+/u, "mysql") },
    };
    const reader = {
      HYPERDRIVE: { connectionString: placeholderBinding() },
      WORLD_AUTHORIZATION_DATABASE_URL: direct("clockgrove_runtime", "world", secret),
    };
    for (const overrides of [binding, binding, reader, reader, binding]) compose(overrides);
    const records = logged.mock.calls.map(([record]) => record);
    expect(
      records.map(({ timestamp, error: { stack, ...error }, ...record }) => ({ ...record, error })),
    ).toEqual(
      ["invalid Hyperdrive binding", "invalid reader connection"].map((message) => ({
        schemaVersion: 11,
        level: "error",
        event: "identity_configuration_unavailable",
        codeVersion: "wave0",
        environment: "staging",
        error: { name: "IdentityConfigurationError", message },
      })),
    );
    const text = JSON.stringify(records);
    for (const value of [secret, "authority.example.test", "mysql:", "postgresql:"])
      expect(text).not.toContain(value);
  } finally {
    logged.mockRestore();
  }
});

// Issue 2072: a world's or an actor's owner may be the first to need the place's, and may run anywhere.
it("creates a place's owner from the Worker, without a hint, before a call that reaches it through another owner", async () => {
  runsBesideDatabase();
  const asked: string[] = [];
  const owners = (kind: string) => ({
    idFromName: (name: string) => ({ name, toString: () => name }),
    get: (_id: unknown, options?: { locationHint?: string }) => {
      const say = (method: string) => async () =>
        void asked.push(`${kind}.${method} ${options?.locationHint ?? "from here"}`);
      return { present: say("present"), submitWorldCommand: say("act"), talk: say("talk") };
    },
  });
  const environment = (OWNER_CREATION?: string) =>
    ({
      WORLD_DO: owners("world"),
      SPACE_DO: owners("space"),
      ACTOR_AGENT_DO: owners("actor"),
      DURABLE_OBJECT_LOCATION_HINT: "wnam",
      OWNER_CREATION,
    }) as unknown as native.RuntimeEnvironment;
  const scope = (spaceId: string) =>
    ({ tenantId: "t", worldId: "w", timelineId: "l", spaceId }) as never;
  const act = (env: native.RuntimeEnvironment, spaceId: string) =>
    native
      .submitOwnedWorldCommand(
        env,
        { scope: scope(spaceId), command: { type: "object.create" } } as never,
        {
          tenantId: "t",
          worldId: "w",
          timelineId: "l",
          spaceId,
          worldMembershipId: "member",
          grants: ["runtime:world-command"],
        } as never,
      )
      .catch(
        // The stand-in owner has no answer to give.
        () => undefined,
      );
  await act(environment(), "first");
  await act(environment(), "first");
  expect(asked.splice(0).sort()).toEqual(["space.act from here", "space.act from here"]);
  await native.composeTurnOwners(environment()).talk(
    "keeper",
    {} as never,
    {} as never,
    {
      scope: scope("second"),
    } as never,
  );
  expect(asked.splice(0)).toEqual(["space.present from here", "actor.talk from here"]);
  await act(environment("hint"), "third");
  expect(asked).toEqual(["space.act wnam"]);
});
