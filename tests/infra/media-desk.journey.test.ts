import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { declaredSecrets, readJson } from "../../infra/check-configuration.mjs";
import { secretSchema, worldEnvironmentSchema } from "../../infra/environment-schema.ts";
import { mediaDeskSecrets, workerVariables } from "../../scripts/ci/deploy.mjs";
import { resourceAddresses } from "../../scripts/ci/deployment-authority.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const schema = worldEnvironmentSchema("clockgrove-test-world");
const fixture = () => readJson(root, "worlds/fixture/deploy/environments/development.json");
const desk = {
  url: "https://desk.example.test",
  publicKey: { kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" },
};
const bucket = "clockgrove-clockgrove-test-world--development--media";
// `null` leaves the block or the bucket out.
const withDesk = async (mediaDesk: unknown = desk, name: string | null = bucket) => {
  const base = await fixture();
  return {
    ...base,
    mediaDesk: mediaDesk ?? undefined,
    resources: {
      ...base.resources,
      buckets: { ...base.resources.buckets, mediaDesk: name ?? undefined },
    },
  };
};
const jwk = JSON.stringify({ ...desk.publicKey, d: "nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A" });
const declared = secretSchema.parse({
  environment: "development",
  secrets: [{ name: "MEDIA_DESK_SIGNING_JWK", consumer: "runtime/media-desk" }],
});

it("deploys nothing for the media desk when a world does not turn it on", async () => {
  const config = schema.parse(await fixture());
  expect([...resourceAddresses(config)].filter((address) => address.includes("mediaDesk"))).toEqual(
    [],
  );
  // Off, the vars name no desk, and an earlier one goes: Wrangler deletes every var it isn't given.
  expect(workerVariables(config, { MEDIA_DESK: "old" })).not.toHaveProperty("MEDIA_DESK");
  // Only a file that keeps earlier vars gets it blanked, which the runtime reads as off.
  expect(workerVariables(config, { MEDIA_DESK: "old" }, true).MEDIA_DESK).toBe("");
  expect(mediaDeskSecrets(config, declared, { MEDIA_DESK_SIGNING_JWK: jwk })).toEqual({});
  expect(declaredSecrets(config)).not.toHaveProperty("MEDIA_DESK_SIGNING_JWK");
});

it("publishes the desk, its bucket and the signing key when on, refusing a bad key unseen", async () => {
  const config = schema.parse(await withDesk());
  const addresses = resourceAddresses(config);
  expect(addresses).toContain('cloudflare_r2_bucket.artifacts["mediaDesk"]');
  expect(addresses).toContain('cloudflare_r2_bucket_lifecycle.retention["mediaDesk"]');
  expect(JSON.parse(workerVariables(config, {}).MEDIA_DESK)).toEqual(desk);
  expect(declaredSecrets(config)).toHaveProperty("MEDIA_DESK_SIGNING_JWK", "runtime/media-desk");
  expect(mediaDeskSecrets(config, declared, { MEDIA_DESK_SIGNING_JWK: jwk })).toEqual({
    MEDIA_DESK_SIGNING_JWK: jwk,
  });
  const refusal = (secrets: typeof declared, value?: string) => {
    try {
      mediaDeskSecrets(config, secrets, { MEDIA_DESK_SIGNING_JWK: value });
    } catch (error) {
      expect((error as Error).message).not.toContain("nWGx");
      return (error as Error).message;
    }
    throw new Error("accepted");
  };
  expect(refusal({ ...declared, secrets: [] }, jwk)).toMatch(/declared in development/u);
  expect(refusal(declared)).toMatch(/in the deploy environment/u);
  expect(refusal(declared, " ")).toMatch(/in the deploy environment/u);
  expect(refusal(declared, JSON.stringify(desk.publicKey))).toMatch(/Ed25519 private JWK/u);
  expect(refusal(declared, "nWGx not json")).toMatch(/Ed25519 private JWK/u);
});

it("refuses a desk without its bucket, a bucket without its desk, a private key or an http url", async () => {
  const refused = async (manifest: Promise<unknown>) =>
    expect(schema.safeParse(await manifest).success).toBe(false);
  await refused(withDesk(desk, null));
  await refused(withDesk(null));
  await refused(withDesk({ ...desk, publicKey: { ...desk.publicKey, d: "nWGx" } }));
  await refused(withDesk({ ...desk, url: "http://desk.example.test" }));
});

it("expires the desk's held files after a day, in its bucket only", async () => {
  // A text check: no provider can be installed offline to plan the lifecycle.
  const main = await readFile(path.join(root, "infra/opentofu/main.tf"), "utf8");
  const retention = main.slice(main.indexOf('"cloudflare_r2_bucket_lifecycle" "retention"'));
  const resource = retention.slice(0, retention.indexOf("\nresource "));
  expect(resource).toMatch(
    /each\.key == "mediaDesk" \? \[\{[^\]]*prefix = "hold\/"[^\]]*max_age = 86400[^\]]*\}\] : \[\]/u,
  );
  expect(resource).toContain('prefix = "ephemeral/"');
});
