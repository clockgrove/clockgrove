// test-tier: 1
// test-seconds: 8
// test-claim: Hosted guest credentials live outside game storage and keep their scope on redeploy.
// test-reason: Runs the published Worker and its durable SQLite objects across restarts.
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { bundleLocalWorker } from "../local/world.js";
import {
  guestDefinition,
  localWorldSource,
  serializeGuestDefinition,
} from "../local/world-pack.js";
import { guestDefinitionKey } from "../src/living-guests.js";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(
  require.resolve("wrangler/package.json"),
)("miniflare");
const origin = "https://living.example";
const url = origin + "/v1/guests/guest";
let root: string;
let script: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "living-deploy-"));
  script = await bundleLocalWorker(
    root,
    path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts"),
  );
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
async function deploy(
  name: string,
  opening: string,
  run: (
    send: (init: RequestInit) => Promise<Response>,
    action: (token: string, step: string) => Promise<unknown>,
  ) => Promise<void>,
) {
  const published = await guestDefinition(
    await localWorldSource(path.resolve(import.meta.dirname, "../../../worlds/fixture")),
  );
  if (!published) throw new Error("missing visitor policy");
  const { definition } = published;
  const policy = { ...definition.policy, opening, sharedGuests: true, livingOnly: true };
  const bytes = serializeGuestDefinition({ ...definition, policy });
  const digest = createHash("sha256").update(bytes).digest("hex");
  const worker = new Miniflare(
    convertV4MiniflareOptions({
      name: "living",
      host: "127.0.0.1",
      rootPath: root,
      modulesRoot: path.dirname(script),
      modules: true,
      scriptPath: script,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      cf: false,
      resourcePersistencePath: path.join(root, name),
      durableObjects: { GUEST_DO: { className: "GuestDO", useSQLite: true } },
      r2Buckets: ["ASSETS_BUCKET"],
      bindings: {
        RUNTIME_ORIGIN: origin,
        PROVIDER_ENVIRONMENT: "local",
        GUEST_DEFINITION: digest,
      },
    }),
  );
  try {
    await (await worker.getR2Bucket("ASSETS_BUCKET")).put(guestDefinitionKey(digest), bytes);
    await run(
      (init) => worker.dispatchFetch(url, init),
      async (token, step) => {
        const objects = await worker.getDurableObjectNamespace("GUEST_DO");
        const store = objects.get(objects.idFromName("living-guests"));
        const response = await store.fetch(origin + "/internal/guest-actions", {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "clockgrove-guest-digest": digest,
            "clockgrove-request-admitted": "1",
          },
          body: JSON.stringify({
            step,
            key: "once",
            request: "act",
            ...(step === "answer" && { answer: "saved" }),
          }),
        });
        expect(response.status).toBe(200);
        return response.json();
      },
    );
  } finally {
    await worker.dispose();
  }
}
it("claim 1 issues guests without opening a game database", async () => {
  await deploy("identity", "Dawn", async (send) => {
    expect((await send({ method: "POST" })).status).toBe(201);
  });
  const dir = path.join(root, "identity");
  const tables = (await readdir(dir, { recursive: true }))
    .filter((name) => name.endsWith(".sqlite"))
    .flatMap((name) => {
      const db = new DatabaseSync(path.join(dir, name), { readOnly: true });
      try {
        return db
          .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
          .all()
          .map((row) => row.name);
      } finally {
        db.close();
      }
    });
  expect(tables).toContain("guest_tokens");
  expect(tables).not.toContain("games");
});
it("claim 2 keeps the same visitor and private scope after a definition change", async () => {
  const world = { worldId: "w-private", timelineId: "t-private", spaceId: "beacon.tower" };
  let token: string;
  let subject: string;
  const verify = () => ({ headers: { authorization: "Bearer " + token } });
  await deploy("resume", "Dawn", async (send) => {
    ({ token } = (await (await send({ method: "POST" })).json()) as { token: string });
    expect(token.length).toBeLessThanOrEqual(60);
    ({ subject } = (await (await send(verify())).json()) as { subject: string });
    ({ token } = (await (
      await send({ ...verify(), method: "POST", body: JSON.stringify({ world }) })
    ).json()) as { token: string });
  });
  expect(token!.length).toBeLessThanOrEqual(60);
  await deploy("other", "Dawn", async (send) => {
    expect((await send(verify())).status).toBe(401);
  });
  await deploy("resume", "Dusk", async (send) => {
    const response = await send(verify());
    expect(response.status).toBe(200);
    const value = (await response.json()) as { subject: string; scope: unknown };
    expect(value.subject).toBe(subject);
    expect(value.scope).toMatchObject(world);
  });
});

it("replays a keyed guest receipt after a definition change", async () => {
  let token: string;
  await deploy("receipt", "Dawn", async (send, action) => {
    ({ token } = (await (await send({ method: "POST" })).json()) as { token: string });
    expect(await action(token, "claim")).toMatchObject({ state: "run" });
    expect(await action(token, "answer")).toEqual({ state: "answer", answer: "saved" });
  });
  await deploy("receipt", "Dusk", async (_send, action) => {
    expect(await action(token, "claim")).toEqual({ state: "answer", answer: "saved" });
  });
});
