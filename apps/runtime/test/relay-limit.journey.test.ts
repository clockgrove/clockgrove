// test-tier: 1
// test-reason: Starts the deployed Worker in workerd
// test-seconds: 3
// test-claim: Only a verified relay gets the higher budget behind one address.
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { sha256Hex } from "@clockgrove/kernel";
import { SignJWT } from "jose";
import { expect, it, onTestFinished } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { requestLimits } from "../../../scripts/ci/deployment-authority.mjs";
import { bundleLocalWorker } from "../local/world.js";
import { serializeGuestDefinition } from "../local/world-pack.js";
import { guestDefinitionKey } from "../src/living-guests.js";

const require = createRequire(import.meta.url);
const runtimeRequire = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = runtimeRequire("miniflare");

it("raises only the verified relay's budget across guest and runtime routes", async () => {
  const rootPath = await mkdtemp(path.join(tmpdir(), "relay-limit-"));
  onTestFinished(() => rm(rootPath, { recursive: true, force: true }));
  const scriptPath = await bundleLocalWorker(
    rootPath,
    path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts"),
  );
  const issuer = "https://game.example";
  const other = "https://other.example";
  const keys = { [issuer]: Buffer.alloc(32, 1), [other]: Buffer.alloc(32, 2) };
  const relay = { issuer, subject: "storyteller", requestsPerMinute: 2 };
  const { ratelimits, vars } = requestLimits(
    { budgets: { requestsPerMinute: 1, relay } },
    { world: "harbour", environment: "development" },
  );
  const origin = "https://world.example";
  const definition = serializeGuestDefinition({
    state: { tenantId: "tenant", worldId: "town", timelineId: "live" },
    policy: { sharedGuests: true, spaceDefinitions: [{ id: "here" }] },
  });
  const digest = sha256Hex(definition);
  const options = (guest: boolean) =>
    convertV4MiniflareOptions({
      name: "relay-limit",
      host: "127.0.0.1",
      rootPath,
      modulesRoot: path.dirname(scriptPath),
      modules: true,
      scriptPath,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      cf: false,
      ...(guest && {
        r2Buckets: ["ASSETS_BUCKET"],
        durableObjects: { GUEST_DO: { className: "GuestDO", useSQLite: true } },
      }),
      ratelimits: Object.fromEntries(
        ratelimits.map(({ name, ...limit }: { name: string }) => [name, limit]),
      ),
      bindings: {
        ...vars,
        ...(guest && { GUEST_DEFINITION: digest }),
        RUNTIME_ORIGIN: origin,
        PROVIDER_ENVIRONMENT: "development",
        TRUSTED_ISSUERS: JSON.stringify(
          Object.keys(keys).map((issuer) => ({ kind: "shared-key", issuer, audience: origin })),
        ),
        TRUSTED_ISSUER_KEYS: JSON.stringify(
          Object.fromEntries(
            Object.entries(keys).map(([issuer, key]) => [issuer, key.toString("base64url")]),
          ),
        ),
      },
    });
  const sign = (iss: keyof typeof keys, sub: string, key = keys[iss]) =>
    new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(iss)
      .setSubject(sub)
      .setAudience(origin)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key);
  const token = await sign(issuer, relay.subject);
  const sameSubject = await sign(other, relay.subject);
  const player = await sign(issuer, "player");
  const forged = await sign(issuer, relay.subject, Buffer.alloc(32, 3));
  // Miniflare resets at the wall-clock minute. Repeat with fresh counters only across a reset.
  for (const guest of [false, true]) {
    for (let attempt = 0; ; attempt++) {
      const worker = new Miniflare(options(guest));
      try {
        await worker.ready;
        if (guest)
          await (await worker.getR2Bucket("ASSETS_BUCKET")).put(
            guestDefinitionKey(digest),
            definition,
          );
        const call = async (token?: string, route = "/v1/guests/guest") => {
          const response = await worker.dispatchFetch(origin + route, {
            method: "POST",
            headers: {
              "cf-connecting-ip": "203.0.113.9",
              ...(token && { authorization: `Bearer ${token}` }),
            },
          });
          return (await response.json()).error;
        };
        const minute = () => Math.floor(Date.now() / 60_000);
        const start = minute();
        if (guest) {
          const list = async (program: string) => {
            const response = await worker.dispatchFetch(origin + "/mcp", {
              method: "POST",
              headers: {
                "cf-connecting-ip": "203.0.113.9",
                "Clockgrove-Program": program,
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
            });
            const body = await response.json();
            return (
              body.error ??
              body.result.tools.some(({ name }: { name: string }) => name === "play_join")
            );
          };
          const answers = [
            await list(player),
            await list(forged),
            await list(sameSubject),
            await list(token),
            await list(token),
            await list(token),
          ];
          if (attempt === 0 && minute() !== start) continue;
          expect(answers).toEqual([
            true,
            "rate_limited",
            "rate_limited",
            true,
            true,
            "rate_limited",
          ]);
          break;
        }
        const answers = [
          await call(token),
          await call(sameSubject),
          await call(sameSubject),
          await call(player),
          await call(player),
          await call(),
          await call(forged),
          await call(token, "/v1/runtime/clock/advance"),
          await call(token),
        ];
        if (attempt === 0 && minute() !== start) continue;
        const admitted = "guests-not-served";
        expect(answers).toEqual([
          admitted,
          admitted,
          "rate_limited",
          admitted,
          "rate_limited",
          admitted,
          "rate_limited",
          "local_clock_unavailable",
          "rate_limited",
        ]);
        break;
      } finally {
        await worker.dispose();
      }
    }
  }
});
