import { InMemoryRuntimeLogger } from "@clockgrove/application";
import { expect, it } from "vitest";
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
