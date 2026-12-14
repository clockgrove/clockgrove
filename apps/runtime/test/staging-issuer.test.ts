// The staging Worker configuration, built by the deploy's own functions, must accept a token from
// the shared-key test issuer; a staging deploy once answered it `401 unknown-issuer`.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { TokenRefusedError } from "@clockgrove/application";
import { SignJWT } from "jose";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { trustedIssuerKeys, workerSecrets, workerVariables } from "../../../scripts/ci/deploy.mjs";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { roleConnections } from "../../../scripts/ci/deployment-authority.mjs";
import { mintTestOwnerToken } from "../local/hosted-fixture.js";
import { composeRuntime, type RuntimeEnvironment } from "../src/cloudflare-entry.js";
import { refusingAuthenticationProvider } from "../src/trusted-issuers.js";

const provider = (env: object) =>
  composeRuntime(env as unknown as RuntimeEnvironment).authentication.provider;
const json = async (relative: string) =>
  JSON.parse(await readFile(new URL(`../../../${relative}`, import.meta.url), "utf8"));

it("accepts the test issuer's token in the staging Worker configuration the deploy builds", async () => {
  const config = await json("infra/environments/staging.json");
  const wrangler = await json("infra/wrangler/staging.json");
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
    // workerd's deployed Hyperdrive connection-string form.
    HYPERDRIVE: {
      connectionString: `postgresql://${database.roles.runtime}:${password()}@${randomBytes(16).toString("hex")}.hyperdrive.local:5432/${database.database}?sslmode=disable`,
    },
  };

  // What staging saw: without the issuer keys every token is `unknown-issuer`.
  const { TRUSTED_ISSUER_KEYS: _, ...withoutKeys } = env;
  expect(provider(withoutKeys)).toBe(refusingAuthenticationProvider);

  const staging = provider(env);
  expect(staging).not.toBe(refusingAuthenticationProvider);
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
